import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  GraphQLArgumentConfig,
  GraphQLEnumType,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLInputFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLInterfaceType,
  GraphQLNamedType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLUnionType,
} from "graphql";
import type { GqlExecutionContext, GraphQLContext, GraphQLRouteInfo } from "./context.ts";
import { GraphQLConfigurationError, GraphQLSchemaError } from "./errors.ts";
import { ensureClassFieldsInitialized } from "./mapped-types.ts";
import {
  getClassEnhancers,
  getClassTypeMetadata,
  getEnumMeta,
  getMethodEnhancers,
  getResolverClassMetadata,
  getResolverMethods,
  isGraphQLScalarTypeLike,
  isUnionToken,
  type ConcreteConstructor,
  type GraphQLGuardInput,
  type GraphQLInterceptorInput,
  type NullableOption,
  type ParamDescriptor,
  type ResolverMethodMetadata,
  type StandardSchemaLike,
  type TypeConstructor,
  type TypeOrFunc,
} from "./metadata.ts";
import {
  createDateTimeScalar,
  createJSONScalar,
  DateTime,
  Float,
  ID,
  Int,
  JSONObject,
} from "./scalars.ts";

export interface SchemaFirstResolversMap {
  readonly [typeName: string]:
    | GraphQLScalarType
    | {
        readonly __resolveType?: (
          value: any,
          context: any,
          info: any,
        ) => string | null | undefined | Promise<string | null | undefined>;
        readonly __isTypeOf?: (value: any, context: any, info: any) => boolean | Promise<boolean>;
        readonly [fieldName: string]: unknown;
      };
}

export interface SchemaBuildOptions {
  readonly mode: "code-first" | "schema-first";
  readonly typeDefs?: string | readonly string[];
  readonly typePaths?: readonly string[];
  readonly resolvers?: SchemaFirstResolversMap;
  readonly resolverInstances: readonly { readonly ctor: Function; readonly instance: object }[];
  readonly autoSchemaFile?: boolean | string;
  readonly sortSchema?: boolean;
  readonly orphanedTypes?: readonly TypeConstructor[];
  readonly transformSchema?: (schema: GraphQLSchema) => GraphQLSchema;
  readonly globalGuards?: readonly GraphQLGuardInput[];
  readonly globalInterceptors?: readonly GraphQLInterceptorInput[];
  readonly resolveProvider?: (ctor: Function) => unknown;
  readonly logger?: { warn(msg: string, ctx?: Record<string, unknown>): void };
}

/** 校验并加载当前应用的 `graphql` 包（支持 16.8.1+ 与 17.x）。 */
export async function loadGraphQL(logger?: {
  warn(msg: string, ctx?: Record<string, unknown>): void;
}): Promise<typeof import("graphql")> {
  let gql: typeof import("graphql");
  try {
    gql = await import("graphql");
  } catch (cause) {
    throw new GraphQLConfigurationError(
      'Peer dependency "graphql" is not installed. Run `bun add graphql`.',
      { cause },
    );
  }
  const versionInfo = (gql as { versionInfo?: { major: number; minor: number; patch: number } })
    .versionInfo;
  if (versionInfo) {
    if (versionInfo.major !== 16 && versionInfo.major !== 17) {
      throw new GraphQLConfigurationError(
        `Unsupported graphql-js version ${versionInfo.major}.${versionInfo.minor}.${versionInfo.patch}. Expected 16.x (>=16.8.1) or 17.x.`,
      );
    }
    if (
      versionInfo.major === 16 &&
      (versionInfo.minor < 8 || (versionInfo.minor === 8 && versionInfo.patch < 1))
    ) {
      logger?.warn(
        `graphql-js ${versionInfo.major}.${versionInfo.minor}.${versionInfo.patch} is older than 16.8.1 (CVE-2023-26144). Upgrade to >=16.8.1 or 17.x.`,
        { event: "graphql.version.warning" },
      );
    }
  }
  return gql;
}

function unwrapTypeRef(ref: TypeOrFunc): { value: unknown; listDepth: number } {
  let raw = typeof ref === "function" ? tryCallTypeFunc(ref) : ref;
  let listDepth = 0;
  while (Array.isArray(raw)) {
    if (raw.length !== 1) {
      throw new GraphQLSchemaError(
        `List type annotation must contain exactly one element (received length ${raw.length}).`,
      );
    }
    listDepth++;
    raw = typeof raw[0] === "function" ? tryCallTypeFunc(raw[0]) : raw[0];
  }
  return { value: raw, listDepth };
}

function isClassConstructor(fn: Function): boolean {
  const src = Function.prototype.toString.call(fn);
  if (src.startsWith("class ")) return true;
  // Built-in constructors & scalars
  if (
    fn === String ||
    fn === Number ||
    fn === Boolean ||
    fn === Date ||
    fn === ID ||
    fn === Int ||
    fn === Float ||
    fn === DateTime ||
    fn === JSONObject
  ) {
    return true;
  }
  // Decorated class or class compiled with constructor metadata
  return Boolean(getClassTypeMetadata(fn));
}

function tryCallTypeFunc(fn: Function): unknown {
  if (isClassConstructor(fn)) return fn;
  return (fn as () => unknown)();
}

function applyNullability(
  graphql: typeof import("graphql"),
  namedType: any,
  listDepth: number,
  nullable?: NullableOption,
): any {
  const { GraphQLList, GraphQLNonNull } = graphql;
  if (listDepth === 0) {
    return nullable === true ? namedType : new GraphQLNonNull(namedType);
  }
  let current = namedType;
  const itemsNullable = nullable === "items" || nullable === "itemsAndList";
  const listNullable = nullable === true || nullable === "itemsAndList";
  for (let i = 0; i < listDepth; i++) {
    const inner = i === 0 && itemsNullable ? current : new GraphQLNonNull(current);
    current = new GraphQLList(inner);
  }
  return listNullable ? current : new GraphQLNonNull(current);
}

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

function createWrappedResolver(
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

function wrapSubscriptionField(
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

function writeSchemaFileIfChanged(filePath: string, sdl: string): void {
  const resolved = resolve(process.cwd(), filePath);
  if (existsSync(resolved)) {
    const current = readFileSync(resolved, "utf8");
    if (current === sdl) return;
  }
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, sdl, "utf8");
}

function resolveTypeName(
  typeResult: unknown,
  fallbackObjectTypes: Map<Function, GraphQLObjectType>,
): string | null | undefined {
  if (typeof typeResult === "string") return typeResult;
  if (typeof typeResult === "function") {
    return fallbackObjectTypes.get(typeResult)?.name ?? typeResult.name;
  }
  return typeResult as null | undefined;
}

/**
 * 构建 Code-First GraphQL Schema。
 */
function buildCodeFirstSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): GraphQLSchema {
  const {
    GraphQLBoolean,
    GraphQLEnumType: EnumType,
    GraphQLFloat,
    GraphQLID,
    GraphQLInputObjectType: InputType,
    GraphQLInt,
    GraphQLInterfaceType: InterfaceType,
    GraphQLObjectType: ObjectType,
    GraphQLSchema: Schema,
    GraphQLString,
    GraphQLUnionType: UnionType,
    lexicographicSortSchema,
    printSchema,
    validateSchema,
  } = graphql;

  const dateTimeScalar = createDateTimeScalar(graphql);
  const jsonScalar = createJSONScalar(graphql);

  const objectTypes = new Map<Function, GraphQLObjectType>();
  const inputTypes = new Map<Function, GraphQLInputObjectType>();
  const interfaceTypes = new Map<Function, GraphQLInterfaceType>();
  const enumTypes = new Map<object, GraphQLEnumType>();
  const unionTypes = new Map<object, GraphQLUnionType>();
  const fieldResolversByType = new Map<string, Map<string, GraphQLFieldConfig<any, any>>>();
  const rootQueryFields: GraphQLFieldConfigMap<any, any> = {};
  const rootMutationFields: GraphQLFieldConfigMap<any, any> = {};
  const rootSubscriptionFields: GraphQLFieldConfigMap<any, any> = {};
  const interfaceImplementors = new Map<Function, Set<Function>>();
  const allDiscoveredObjects = new Set<Function>();

  const toNamedType = (raw: unknown): GraphQLNamedType => {
    if (raw === String) return GraphQLString;
    if (raw === Boolean) return GraphQLBoolean;
    if (raw === Number || raw === Float) return GraphQLFloat;
    if (raw === Int) return GraphQLInt;
    if (raw === ID) return GraphQLID;
    if (raw === Date || raw === DateTime) return dateTimeScalar;
    if (raw === JSONObject) return jsonScalar;
    if (isGraphQLScalarTypeLike(raw)) return raw;

    const enumMeta = getEnumMeta(raw);
    if (enumMeta) {
      let existing = enumTypes.get(enumMeta.enumObject);
      if (!existing) {
        const values: Record<
          string,
          { value: string | number; description?: string; deprecationReason?: string }
        > = {};
        for (const [k, v] of Object.entries(enumMeta.enumObject)) {
          // 跳过 TypeScript 数字枚举反向映射键
          if (
            typeof v === "string" &&
            typeof enumMeta.enumObject[v] === "number" &&
            /^\d+$/.test(k)
          ) {
            continue;
          }
          const extra = enumMeta.valuesMap?.[k];
          values[k] = {
            value: v,
            ...(extra?.description ? { description: extra.description } : {}),
            ...(extra?.deprecationReason ? { deprecationReason: extra.deprecationReason } : {}),
          };
        }
        existing = new EnumType({
          name: enumMeta.name,
          description: enumMeta.description,
          values,
        });
        enumTypes.set(enumMeta.enumObject, existing);
      }
      return existing;
    }

    if (isUnionToken(raw)) {
      let existing = unionTypes.get(raw);
      if (!existing) {
        existing = new UnionType({
          name: raw.name,
          description: raw.description,
          types: () => raw.types().map((t) => buildObjectType(t)),
          resolveType: raw.resolveType
            ? async (value, ctx, info) => {
                const res = await raw.resolveType!(value, ctx, info);
                return resolveTypeName(res, objectTypes) ?? undefined;
              }
            : (value) => {
                if (value && typeof value === "object") {
                  if (typeof (value as { __typename?: unknown }).__typename === "string") {
                    return (value as { __typename: string }).__typename;
                  }
                  const ctor = value.constructor as Function;
                  const match = objectTypes.get(ctor);
                  if (match) return match.name;
                }
                return undefined;
              },
        });
        unionTypes.set(raw, existing);
      }
      return existing;
    }

    if (typeof raw === "function") {
      const meta = getClassTypeMetadata(raw);
      if (meta?.kind === "input") return buildInputType(raw);
      if (meta?.kind === "interface") return buildInterfaceType(raw);
      if (meta?.kind === "object") return buildObjectType(raw);
      throw new GraphQLSchemaError(
        `Class "${raw.name || "<anonymous>"}" is referenced in a GraphQL field/arg but is not decorated with @ObjectType, @InputType, or @InterfaceType.`,
      );
    }

    throw new GraphQLSchemaError(`Unsupported GraphQL type reference: ${String(raw)}.`);
  };

  const buildInputType = (ctor: Function): GraphQLInputObjectType => {
    const existing = inputTypes.get(ctor);
    if (existing) return existing;
    const meta = getClassTypeMetadata(ctor);
    if (!meta || meta.kind !== "input") {
      throw new GraphQLSchemaError(`Class "${ctor.name}" must be decorated with @InputType().`);
    }
    const inputType = new InputType({
      name: meta.name,
      description: meta.description,
      fields: (): GraphQLInputFieldConfigMap => {
        const result: GraphQLInputFieldConfigMap = {};
        const fields = ensureClassFieldsInitialized(ctor);
        for (const [, f] of fields) {
          const { value, listDepth } = unwrapTypeRef(f.typeRef);
          const named = toNamedType(value);
          result[f.name] = {
            type: applyNullability(graphql, named, listDepth, f.nullable) as GraphQLInputType,
            description: f.description,
            ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
            ...(f.deprecationReason ? { deprecationReason: f.deprecationReason } : {}),
          };
        }
        return result;
      },
    });
    inputTypes.set(ctor, inputType);
    return inputType;
  };

  const collectImplementedInterfaces = (ctor: Function): Function[] => {
    const meta = getClassTypeMetadata(ctor);
    const out: Function[] = [];
    const seen = new Set<Function>();
    const add = (iface: Function) => {
      if (seen.has(iface)) return;
      seen.add(iface);
      out.push(iface);
      let set = interfaceImplementors.get(iface);
      if (!set) {
        set = new Set();
        interfaceImplementors.set(iface, set);
      }
      set.add(ctor);
    };
    if (meta?.implements) {
      const list = typeof meta.implements === "function" ? meta.implements() : meta.implements;
      for (const i of list) add(i);
    }
    let parent = Object.getPrototypeOf(ctor) as Function | null;
    while (parent && parent !== Function.prototype && parent !== Object) {
      const pMeta = getClassTypeMetadata(parent);
      if (pMeta?.kind === "interface") add(parent);
      parent = Object.getPrototypeOf(parent) as Function | null;
    }
    return out;
  };

  const buildInterfaceType = (ctor: Function): GraphQLInterfaceType => {
    const existing = interfaceTypes.get(ctor);
    if (existing) return existing;
    const meta = getClassTypeMetadata(ctor);
    if (!meta || meta.kind !== "interface") {
      throw new GraphQLSchemaError(`Class "${ctor.name}" must be decorated with @InterfaceType().`);
    }
    const ifaceType = new InterfaceType({
      name: meta.name,
      description: meta.description,
      resolveType: meta.resolveType
        ? async (value, ctx, info) => {
            const res = await meta.resolveType!(value, ctx, info);
            return resolveTypeName(res, objectTypes) ?? undefined;
          }
        : (value) => {
            if (value && typeof value === "object") {
              if (typeof (value as { __typename?: unknown }).__typename === "string") {
                return (value as { __typename: string }).__typename;
              }
              const match = objectTypes.get(value.constructor as Function);
              if (match) return match.name;
            }
            return undefined;
          },
      fields: (): GraphQLFieldConfigMap<any, any> => {
        const result: GraphQLFieldConfigMap<any, any> = {};
        const fields = ensureClassFieldsInitialized(ctor);
        for (const [, f] of fields) {
          const { value, listDepth } = unwrapTypeRef(f.typeRef);
          const named = toNamedType(value);
          result[f.name] = {
            type: applyNullability(graphql, named, listDepth, f.nullable) as GraphQLOutputType,
            description: f.description,
            deprecationReason: f.deprecationReason,
            extensions: f.complexity !== undefined ? { complexity: f.complexity } : undefined,
          };
        }
        return result;
      },
    });
    interfaceTypes.set(ctor, ifaceType);
    return ifaceType;
  };

  const buildObjectType = (ctor: Function): GraphQLObjectType => {
    const existing = objectTypes.get(ctor);
    if (existing) return existing;
    const meta = getClassTypeMetadata(ctor);
    if (!meta || meta.kind !== "object") {
      throw new GraphQLSchemaError(`Class "${ctor.name}" must be decorated with @ObjectType().`);
    }
    allDiscoveredObjects.add(ctor);
    const ifaces = collectImplementedInterfaces(ctor);

    const objType = new ObjectType({
      name: meta.name,
      description: meta.description,
      interfaces: () => ifaces.map((i) => buildInterfaceType(i)),
      fields: (): GraphQLFieldConfigMap<any, any> => {
        const result: GraphQLFieldConfigMap<any, any> = {};
        const fields = ensureClassFieldsInitialized(ctor);
        for (const [, f] of fields) {
          const { value, listDepth } = unwrapTypeRef(f.typeRef);
          const named = toNamedType(value);
          result[f.name] = {
            type: applyNullability(graphql, named, listDepth, f.nullable) as GraphQLOutputType,
            description: f.description,
            deprecationReason: f.deprecationReason,
            extensions: f.complexity !== undefined ? { complexity: f.complexity } : undefined,
          };
        }
        const attached = fieldResolversByType.get(meta.name);
        if (attached) {
          for (const [fName, fCfg] of attached) {
            result[fName] = fCfg;
          }
        }
        return result;
      },
    });
    objectTypes.set(ctor, objType);
    return objType;
  };

  const buildArgsConfig = (params: readonly ParamDescriptor[]): GraphQLFieldConfigArgumentMap => {
    const args: GraphQLFieldConfigArgumentMap = {};
    for (const p of params) {
      if (p.kind === "arg") {
        if (p.typeRef === undefined) {
          throw new GraphQLSchemaError(
            `Code-first @Args("${p.name}") requires a type argument (e.g. @Args("${p.name}", () => ID)).`,
          );
        }
        const { value, listDepth } = unwrapTypeRef(p.typeRef);
        const named = toNamedType(value);
        const cfg: GraphQLArgumentConfig = {
          type: applyNullability(graphql, named, listDepth, p.options.nullable) as GraphQLInputType,
          description: p.options.description,
          ...(p.options.defaultValue !== undefined ? { defaultValue: p.options.defaultValue } : {}),
        };
        args[p.name] = cfg;
      } else if (p.kind === "args" && p.typeRef) {
        const { value } = unwrapTypeRef(p.typeRef);
        if (typeof value === "function") {
          const meta = getClassTypeMetadata(value);
          if (meta?.kind === "args") {
            const fields = ensureClassFieldsInitialized(value);
            for (const [, f] of fields) {
              const inner = unwrapTypeRef(f.typeRef);
              const named = toNamedType(inner.value);
              args[f.name] = {
                type: applyNullability(
                  graphql,
                  named,
                  inner.listDepth,
                  f.nullable,
                ) as GraphQLInputType,
                description: f.description,
                ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
              };
            }
          } else {
            const named = toNamedType(value);
            args.input = {
              type: applyNullability(graphql, named, 0, false) as GraphQLInputType,
            };
          }
        }
      }
    }
    return args;
  };

  // 注册所有 Resolver 方法
  for (const { ctor, instance } of options.resolverInstances) {
    const rMeta = getResolverClassMetadata(ctor);
    if (!rMeta) continue;
    const methods = getResolverMethods(ctor);
    let targetObjectName: string | undefined;
    if (rMeta.targetType) {
      const resolvedTarget =
        typeof rMeta.targetType === "function"
          ? tryCallTypeFunc(rMeta.targetType)
          : rMeta.targetType;
      if (typeof resolvedTarget === "string") {
        targetObjectName = resolvedTarget;
      } else if (typeof resolvedTarget === "function") {
        const tMeta = getClassTypeMetadata(resolvedTarget);
        if (tMeta?.kind === "object") {
          buildObjectType(resolvedTarget);
          targetObjectName = tMeta.name;
        }
      }
    }

    for (const method of methods) {
      if (method.kind === "resolveField") {
        if (!targetObjectName) {
          throw new GraphQLSchemaError(
            `@ResolveField("${method.fieldName}") on "${ctor.name}" requires @Resolver(() => TargetType).`,
          );
        }
        const { value, listDepth } = unwrapTypeRef(method.typeRef);
        const named = toNamedType(value);
        const fieldCfg: GraphQLFieldConfig<any, any> = {
          type: applyNullability(
            graphql,
            named,
            listDepth,
            method.options.nullable,
          ) as GraphQLOutputType,
          args: buildArgsConfig(method.params),
          description: method.options.description,
          deprecationReason: method.options.deprecationReason,
          extensions:
            method.options.complexity !== undefined
              ? { complexity: method.options.complexity }
              : undefined,
          resolve: createWrappedResolver(
            graphql,
            instance,
            ctor,
            method,
            targetObjectName,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          ),
        };
        let map = fieldResolversByType.get(targetObjectName);
        if (!map) {
          map = new Map();
          fieldResolversByType.set(targetObjectName, map);
        }
        map.set(method.fieldName, fieldCfg);
        continue;
      }

      if (method.typeRef === undefined) {
        throw new GraphQLSchemaError(
          `Code-first @${method.kind}("${method.fieldName}") on "${ctor.name}" requires a return type.`,
        );
      }
      const { value, listDepth } = unwrapTypeRef(method.typeRef);
      const named = toNamedType(value);

      if (method.kind === "subscription") {
        const sub = wrapSubscriptionField(
          graphql,
          instance,
          ctor,
          method,
          options.globalGuards ?? [],
          options.globalInterceptors ?? [],
          options.resolveProvider,
        );
        rootSubscriptionFields[method.fieldName] = {
          type: applyNullability(
            graphql,
            named,
            listDepth,
            method.options.nullable,
          ) as GraphQLOutputType,
          args: buildArgsConfig(method.params),
          description: method.options.description,
          deprecationReason: method.options.deprecationReason,
          extensions:
            method.options.complexity !== undefined
              ? { complexity: method.options.complexity }
              : undefined,
          subscribe: sub.subscribe,
          resolve: sub.resolve,
        };
      } else {
        const bucket = method.kind === "query" ? rootQueryFields : rootMutationFields;
        const parentName = method.kind === "query" ? "Query" : "Mutation";
        bucket[method.fieldName] = {
          type: applyNullability(
            graphql,
            named,
            listDepth,
            method.options.nullable,
          ) as GraphQLOutputType,
          args: buildArgsConfig(method.params),
          description: method.options.description,
          deprecationReason: method.options.deprecationReason,
          extensions:
            method.options.complexity !== undefined
              ? { complexity: method.options.complexity }
              : undefined,
          resolve: createWrappedResolver(
            graphql,
            instance,
            ctor,
            method,
            parentName,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          ),
        };
      }
    }
  }

  // 注册孤立类型（orphanedTypes）
  for (const orphan of options.orphanedTypes ?? []) {
    const meta = getClassTypeMetadata(orphan);
    if (meta?.kind === "object") buildObjectType(orphan);
    else if (meta?.kind === "interface") buildInterfaceType(orphan);
    else if (meta?.kind === "input") buildInputType(orphan);
  }

  const extraTypes: GraphQLNamedType[] = [
    ...objectTypes.values(),
    ...interfaceTypes.values(),
    ...inputTypes.values(),
  ];

  let schema = new Schema({
    query:
      Object.keys(rootQueryFields).length > 0
        ? new ObjectType({ name: "Query", fields: rootQueryFields })
        : undefined,
    mutation:
      Object.keys(rootMutationFields).length > 0
        ? new ObjectType({ name: "Mutation", fields: rootMutationFields })
        : undefined,
    subscription:
      Object.keys(rootSubscriptionFields).length > 0
        ? new ObjectType({ name: "Subscription", fields: rootSubscriptionFields })
        : undefined,
    types: extraTypes,
  });

  if (options.sortSchema) {
    schema = lexicographicSortSchema(schema);
  }
  if (options.transformSchema) {
    schema = options.transformSchema(schema);
  }

  const errors = validateSchema(schema);
  if (errors.length > 0) {
    throw new GraphQLSchemaError(
      `Invalid GraphQL schema:\n${errors.map((e) => `  - ${e.message}`).join("\n")}`,
    );
  }

  if (options.autoSchemaFile) {
    const filePath =
      typeof options.autoSchemaFile === "string" ? options.autoSchemaFile : "schema.gql";
    writeSchemaFileIfChanged(filePath, `${printSchema(schema)}\n`);
  }

  return schema;
}

/**
 * 构建 Schema-First GraphQL Schema（合并 `typeDefs` 与 `typePaths` SDL，并按名绑定 Resolver）。
 */
async function buildSchemaFirstSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): Promise<GraphQLSchema> {
  const { buildASTSchema, concatAST, lexicographicSortSchema, parse, validateSchema } = graphql;
  const sdlParts: string[] = [];

  if (options.typeDefs) {
    if (typeof options.typeDefs === "string") {
      sdlParts.push(options.typeDefs);
    } else {
      sdlParts.push(...options.typeDefs);
    }
  }

  if (options.typePaths && options.typePaths.length > 0) {
    const matchedFiles = new Set<string>();
    for (const pattern of options.typePaths) {
      const glob = new Bun.Glob(pattern);
      let count = 0;
      for await (const file of glob.scan({ cwd: process.cwd(), absolute: true })) {
        matchedFiles.add(file);
        count++;
      }
      if (count === 0) {
        throw new GraphQLSchemaError(
          `typePaths pattern "${pattern}" matched no GraphQL SDL files.`,
        );
      }
    }
    const sorted = [...matchedFiles].sort();
    for (const file of sorted) {
      sdlParts.push(readFileSync(file, "utf8"));
    }
  }

  if (sdlParts.length === 0) {
    throw new GraphQLSchemaError(
      "Schema-first mode requires at least one SDL string in typeDefs or file in typePaths.",
    );
  }

  const asts = sdlParts.map((sdl) => parse(sdl));
  const mergedAst = asts.length === 1 ? asts[0]! : concatAST(asts);
  let schema = buildASTSchema(mergedAst, { assumeValidSDL: false });

  // 1. 绑定 resolvers map（Scalar, __resolveType, __isTypeOf, plain field resolvers）
  if (options.resolvers) {
    for (const [typeName, entry] of Object.entries(options.resolvers)) {
      const gqlType = schema.getType(typeName);
      if (!gqlType) {
        throw new GraphQLSchemaError(
          `Resolver entry "${typeName}" does not match any type in the SDL schema.`,
        );
      }
      if (isGraphQLScalarTypeLike(entry)) {
        const scalar = gqlType as GraphQLScalarType & Record<string, unknown>;
        const src = entry as GraphQLScalarType & Record<string, unknown>;
        scalar.serialize = entry.serialize.bind(entry);
        scalar.parseValue = entry.parseValue.bind(entry);
        scalar.parseLiteral = entry.parseLiteral.bind(entry);
        // graphql-js 17 执行路径使用 coerce* 方法
        for (const method of [
          "coerceOutputValue",
          "coerceInputValue",
          "coerceInputLiteral",
          "valueToLiteral",
        ] as const) {
          if (typeof src[method] === "function") {
            scalar[method] = (src[method] as Function).bind(entry);
          }
        }
        if (entry.description) scalar.description = entry.description;
        if (entry.specifiedByURL) scalar.specifiedByURL = entry.specifiedByURL;
        continue;
      }
      if (typeof entry === "object" && entry !== null) {
        if ("__resolveType" in entry && typeof entry.__resolveType === "function") {
          const resolverFn = entry.__resolveType;
          (gqlType as GraphQLInterfaceType | GraphQLUnionType).resolveType = async (
            value,
            context,
            info,
          ) => (await resolverFn(value, context, info)) ?? undefined;
        }
        if ("__isTypeOf" in entry && typeof entry.__isTypeOf === "function") {
          (gqlType as GraphQLObjectType).isTypeOf = entry.__isTypeOf;
        }
        if (graphql.isObjectType(gqlType) || graphql.isInterfaceType(gqlType)) {
          const fields = gqlType.getFields();
          for (const [fName, fVal] of Object.entries(entry)) {
            if (fName === "__resolveType" || fName === "__isTypeOf") continue;
            const field = fields[fName];
            if (!field) {
              throw new GraphQLSchemaError(
                `Resolver field "${typeName}.${fName}" does not exist in the SDL schema.`,
              );
            }
            if (typeof fVal === "function") {
              field.resolve = fVal as any;
            } else if (typeof fVal === "object" && fVal !== null) {
              const obj = fVal as { resolve?: any; subscribe?: any };
              if (typeof obj.resolve === "function") field.resolve = obj.resolve;
              if (typeof obj.subscribe === "function") field.subscribe = obj.subscribe;
            }
          }
        }
      }
    }
  }

  // 2. 绑定 @Resolver() 类方法并严格校验 SDL 字段存在
  for (const { ctor, instance } of options.resolverInstances) {
    const rMeta = getResolverClassMetadata(ctor);
    if (!rMeta) continue;
    const targetName =
      typeof rMeta.targetType === "string"
        ? rMeta.targetType
        : typeof rMeta.targetType === "function"
          ? rMeta.targetType.name
          : undefined;
    const methods = getResolverMethods(ctor);

    for (const method of methods) {
      if (method.kind === "query" || method.kind === "mutation" || method.kind === "subscription") {
        const rootType =
          method.kind === "query"
            ? schema.getQueryType()
            : method.kind === "mutation"
              ? schema.getMutationType()
              : schema.getSubscriptionType();
        if (!rootType) {
          throw new GraphQLSchemaError(
            `@${method.kind}("${method.fieldName}") on "${ctor.name}" has no matching root ${method.kind} type in SDL.`,
          );
        }
        const field = rootType.getFields()[method.fieldName];
        if (!field) {
          throw new GraphQLSchemaError(
            `@${method.kind}("${method.fieldName}") on "${ctor.name}" does not exist on SDL type "${rootType.name}".`,
          );
        }
        if (method.kind === "subscription") {
          const sub = wrapSubscriptionField(
            graphql,
            instance,
            ctor,
            method,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          );
          field.subscribe = sub.subscribe;
          field.resolve = sub.resolve;
        } else {
          field.resolve = createWrappedResolver(
            graphql,
            instance,
            ctor,
            method,
            rootType.name,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          );
        }
      } else if (method.kind === "resolveField") {
        if (!targetName) {
          throw new GraphQLSchemaError(
            `@ResolveField("${method.fieldName}") on "${ctor.name}" requires @Resolver("TypeName").`,
          );
        }
        const targetType = schema.getType(targetName);
        if (
          !targetType ||
          (!graphql.isObjectType(targetType) && !graphql.isInterfaceType(targetType))
        ) {
          throw new GraphQLSchemaError(
            `@Resolver("${targetName}") on "${ctor.name}" does not match an object type in SDL.`,
          );
        }
        const field = targetType.getFields()[method.fieldName];
        if (!field) {
          throw new GraphQLSchemaError(
            `@ResolveField("${method.fieldName}") on "${ctor.name}" does not exist on SDL type "${targetName}".`,
          );
        }
        field.resolve = createWrappedResolver(
          graphql,
          instance,
          ctor,
          method,
          targetName,
          options.globalGuards ?? [],
          options.globalInterceptors ?? [],
          options.resolveProvider,
        );
      }
    }
  }

  if (options.sortSchema) {
    schema = lexicographicSortSchema(schema);
  }
  if (options.transformSchema) {
    schema = options.transformSchema(schema);
  }

  const errors = validateSchema(schema);
  if (errors.length > 0) {
    throw new GraphQLSchemaError(
      `Invalid GraphQL schema:\n${errors.map((e) => `  - ${e.message}`).join("\n")}`,
    );
  }

  return schema;
}

export async function buildGraphQLSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): Promise<GraphQLSchema> {
  if (options.mode === "schema-first") {
    return buildSchemaFirstSchema(graphql, options);
  }
  return buildCodeFirstSchema(graphql, options);
}
