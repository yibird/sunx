import type { GqlExecutionContext, GraphQLContext, GraphQLRouteInfo } from "../context.ts";
import { GraphQLSchemaError } from "../errors.ts";
import { getClassEnhancers, getMethodEnhancers } from "../metadata/registry.ts";
import {
  type ConcreteConstructor,
  type GraphQLGuardInput,
  type GraphQLInterceptorInput,
  type ResolverMethodMetadata,
  type StandardSchemaLike,
} from "../metadata/types.ts";

function isAbortLike(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error(reason ? String(reason) : "Operation cancelled"), {
    extensions: { code: "SERVICE_UNAVAILABLE", status: 503 },
  });
}

function instantiateGuardOrInterceptor<T>(
  input: T | ConcreteConstructor<T>,
  resolveProvider?: (ctor: Function) => unknown,
): T {
  if (typeof input === "function") {
    const isClass =
      input.prototype &&
      (typeof (input.prototype as { canActivate?: unknown }).canActivate === "function" ||
        typeof (input.prototype as { intercept?: unknown }).intercept === "function");
    if (isClass) {
      if (resolveProvider) {
        try {
          const resolved = resolveProvider(input);
          if (resolved) return resolved as T;
        } catch {
          /* 未注册为 Provider 时直接实例化 */
        }
      }
      return new (input as ConcreteConstructor<T>)();
    }
  }
  return input as T;
}

async function validateWithStandardSchema(
  graphql: typeof import("graphql"),
  schema: StandardSchemaLike,
  value: unknown,
): Promise<unknown> {
  const result = await schema["~standard"].validate(value);
  if (result.issues && result.issues.length > 0) {
    const first = result.issues[0]!;
    throw new graphql.GraphQLError(first.message || "Validation failed", {
      extensions: {
        code: "BAD_USER_INPUT",
        issues: result.issues.map((i) => ({
          message: i.message,
          ...(i.path ? { path: i.path } : {}),
        })),
      },
    });
  }
  return (result as { value: unknown }).value;
}

/** 包装 Resolver 方法，依次执行 AbortSignal 检查、Guards、Interceptors 洋葱链及参数校验。 */
export function createWrappedResolver(
  graphql: typeof import("graphql"),
  instance: object,
  ctor: Function,
  methodMeta: ResolverMethodMetadata,
  parentTypeName: string,
  globalGuards: readonly GraphQLGuardInput[],
  globalInterceptors: readonly GraphQLInterceptorInput[],
  resolveProvider?: (ctor: Function) => unknown,
): (
  parent: unknown,
  args: Record<string, unknown>,
  context: GraphQLContext,
  info: unknown,
) => Promise<unknown> {
  const classEnh = getClassEnhancers(ctor);
  const methodEnh = getMethodEnhancers(ctor, methodMeta.methodName);
  const mergedMeta = new Map<string | symbol, unknown>();
  if (classEnh) for (const [k, v] of classEnh.metadata) mergedMeta.set(k, v);
  if (methodEnh) for (const [k, v] of methodEnh.metadata) mergedMeta.set(k, v);

  const guards = [...globalGuards, ...(classEnh?.guards ?? []), ...(methodEnh?.guards ?? [])].map(
    (g) => instantiateGuardOrInterceptor<any>(g, resolveProvider),
  );

  const interceptors = [
    ...globalInterceptors,
    ...(classEnh?.interceptors ?? []),
    ...(methodEnh?.interceptors ?? []),
  ].map((i) => instantiateGuardOrInterceptor<any>(i, resolveProvider));

  const routeMethod: GraphQLRouteInfo["method"] =
    methodMeta.kind === "query"
      ? "QUERY"
      : methodMeta.kind === "mutation"
        ? "MUTATION"
        : methodMeta.kind === "subscription"
          ? "SUBSCRIPTION"
          : "FIELD";

  const route: GraphQLRouteInfo = Object.freeze({
    path: `${parentTypeName}.${methodMeta.fieldName}`,
    method: routeMethod,
    metadata: mergedMeta,
  });

  const targetFn = (instance as Record<string, Function>)[methodMeta.methodName]!.bind(instance);

  const invokeWithParams = async (
    parent: unknown,
    args: Record<string, unknown>,
    context: GraphQLContext,
    info: unknown,
  ): Promise<unknown> => {
    if (methodMeta.params.length === 0) {
      // 无参数装饰器时，若方法声明了参数，默认传入 GqlExecutionContext（或直接无参调用）
      return targetFn();
    }
    const callArgs: unknown[] = [];
    for (const p of methodMeta.params) {
      if (p.kind === "parent") {
        callArgs.push(parent);
      } else if (p.kind === "context") {
        callArgs.push(context);
      } else if (p.kind === "info") {
        callArgs.push(info);
      } else if (p.kind === "arg") {
        let val = args[p.name];
        if (p.options.schema) {
          val = await validateWithStandardSchema(graphql, p.options.schema, val);
        }
        callArgs.push(val);
      } else if (p.kind === "args") {
        let val: unknown = args;
        if (p.schema) {
          val = await validateWithStandardSchema(graphql, p.schema, val);
        }
        callArgs.push(val);
      }
    }
    return targetFn(...callArgs);
  };

  return async (parent, args, context, info) => {
    if (context?.signal?.aborted) {
      throw isAbortLike(context.signal);
    }

    const execCtx: GqlExecutionContext = {
      ...(context?.req ? { req: context.req } : {}),
      headers: context?.headers ?? new Headers(),
      ...(context?.http !== undefined ? { http: context.http } : {}),
      state: context?.state ?? {},
      user: context?.user,
      signal: context?.signal ?? new AbortController().signal,
      parent,
      args,
      context,
      info,
      route,
    };

    // 1. Guards
    for (const guard of guards) {
      if (execCtx.signal.aborted) throw isAbortLike(execCtx.signal);
      const allowed =
        typeof guard === "function" ? await guard(execCtx) : await guard.canActivate(execCtx);
      // 同步 Guard 写入的 user 到共享 context
      if (execCtx.user !== undefined && context) context.user = execCtx.user;
      if (!allowed) {
        throw new graphql.GraphQLError("Forbidden", {
          extensions: { code: "FORBIDDEN", status: 403 },
        });
      }
    }

    // 2. Interceptors onion chain
    let index = 0;
    const dispatch = async (): Promise<unknown> => {
      if (execCtx.signal.aborted) throw isAbortLike(execCtx.signal);
      if (index >= interceptors.length) {
        return invokeWithParams(parent, args, context, info);
      }
      const current = interceptors[index++]!;
      return typeof current === "function"
        ? current(execCtx, dispatch)
        : current.intercept(execCtx, dispatch);
    };

    return dispatch();
  };
}

function defaultSubscriptionResolve(fieldName: string) {
  return (payload: unknown): unknown => {
    if (payload && typeof payload === "object" && fieldName in payload) {
      return (payload as Record<string, unknown>)[fieldName];
    }
    return payload;
  };
}

/** 包装 Subscription 字段的 `subscribe` 与 `resolve`，支持 `filter` 与 `AbortSignal` 优雅取消。 */
export function wrapSubscriptionField(
  graphql: typeof import("graphql"),
  instance: object,
  ctor: Function,
  methodMeta: ResolverMethodMetadata,
  globalGuards: readonly GraphQLGuardInput[],
  globalInterceptors: readonly GraphQLInterceptorInput[],
  resolveProvider?: (ctor: Function) => unknown,
): {
  subscribe: (
    parent: unknown,
    args: Record<string, unknown>,
    context: GraphQLContext,
    info: unknown,
  ) => Promise<AsyncIterable<unknown>>;
  resolve: (
    payload: unknown,
    args: Record<string, unknown>,
    context: GraphQLContext,
    info: unknown,
  ) => unknown | Promise<unknown>;
} {
  const subscribeRaw = createWrappedResolver(
    graphql,
    instance,
    ctor,
    methodMeta,
    "Subscription",
    globalGuards,
    globalInterceptors,
    resolveProvider,
  );
  const filterFn = methodMeta.options.filter;
  const resolveFn = methodMeta.options.resolve ?? defaultSubscriptionResolve(methodMeta.fieldName);

  const subscribe = async (
    parent: unknown,
    args: Record<string, unknown>,
    context: GraphQLContext,
    info: unknown,
  ): Promise<AsyncIterable<unknown>> => {
    const iterable = (await subscribeRaw(parent, args, context, info)) as AsyncIterable<unknown>;
    if (!iterable || typeof iterable[Symbol.asyncIterator] !== "function") {
      throw new GraphQLSchemaError(
        `@Subscription "${methodMeta.fieldName}" must return an AsyncIterable.`,
      );
    }
    if (!filterFn) return iterable;

    const rawIt = iterable[Symbol.asyncIterator]();
    return {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<unknown>> {
            while (true) {
              if (context?.signal?.aborted) {
                await rawIt.return?.();
                return { value: undefined, done: true };
              }
              const step = await rawIt.next();
              if (step.done) return step;
              const pass = await filterFn(step.value, args, context, info);
              if (pass) return step;
            }
          },
          return() {
            return rawIt.return?.() ?? Promise.resolve({ value: undefined, done: true });
          },
          throw(err?: unknown) {
            return rawIt.throw?.(err) ?? Promise.reject(err);
          },
        };
      },
    };
  };

  return { subscribe, resolve: resolveFn };
}
