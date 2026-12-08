import type {
  RpcCallContext,
  RpcInterceptor,
  RpcProcedureKind,
  RpcProcedureMeta,
} from "./contracts.ts";
import { RpcConfigurationError } from "./errors.ts";
import {
  assertRpcSchema,
  type InferRpcInput,
  type InferRpcOutput,
  type RpcSchema,
} from "./schema.ts";

const PROCEDURE_SYMBOL = Symbol.for("sunx.rpc.procedure");
const ROUTER_SYMBOL = Symbol.for("sunx.rpc.router");

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor", "then", "toJSON"]);
const VALID_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

/** 过程处理器入参视图。 */
export interface RpcHandlerArgs<TInput> {
  readonly input: TInput;
  readonly ctx: RpcCallContext;
  readonly signal: AbortSignal;
}

export type RpcUnaryHandler<TInput, TOutput> = (
  args: RpcHandlerArgs<TInput>,
) => TOutput | Promise<TOutput>;

export type RpcStreamHandler<TInput, TChunk> = (
  args: RpcHandlerArgs<TInput>,
) => AsyncIterable<TChunk> | Iterable<TChunk> | Promise<AsyncIterable<TChunk> | Iterable<TChunk>>;

/** 已编译冻结的单条 RPC 过程定义（同时携带编译期类型信息供客户端推导）。 */
export interface RpcProcedureDefinition<
  TKind extends RpcProcedureKind = RpcProcedureKind,
  TClientInput = void,
  TOutput = unknown,
> {
  readonly [PROCEDURE_SYMBOL]: true;
  readonly kind: TKind;
  readonly inputSchema?: RpcSchema<unknown, unknown>;
  readonly outputSchema?: RpcSchema<unknown, unknown>;
  readonly meta: RpcProcedureMeta;
  readonly interceptors: readonly RpcInterceptor[];
  readonly handler: (args: RpcHandlerArgs<any>) => unknown;
  /** 编译期幽灵类型锚点，运行时不存在。 */
  readonly _types?: {
    readonly input: TClientInput;
    readonly output: TOutput;
  };
}

/** 任意嵌套的 RPC 路由记录形态。 */
export type RpcRouterRecord = {
  readonly [key: string]: RpcProcedureDefinition<any, any, any> | RpcRouter<any>;
};

/** 已声明的 RPC 路由树；支持嵌套组合并在启动期预展平为 O(1) 查找表。 */
export interface RpcRouter<TRoutes extends RpcRouterRecord = RpcRouterRecord> {
  readonly [ROUTER_SYMBOL]: true;
  readonly routes: TRoutes;
}

/** 运行期展平后的单条过程条目。 */
export interface CompiledRpcProcedure {
  readonly path: string;
  readonly definition: RpcProcedureDefinition<any, any, any>;
}

/** 判断值是否为 `RpcProcedureDefinition`。 */
export function isRpcProcedure(value: unknown): value is RpcProcedureDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[PROCEDURE_SYMBOL] === true
  );
}

/** 判断值是否为 `RpcRouter`。 */
export function isRpcRouter(value: unknown): value is RpcRouter {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[ROUTER_SYMBOL] === true
  );
}

/**
 * 不可变流式过程构建器：
 * ```ts
 * const getUser = defineProcedure
 *   .input(z.object({ id: z.string() }))
 *   .meta({ auth: "required" })
 *   .query(({ input }) => ({ id: input.id }));
 * ```
 */
export interface RpcProcedureBuilder<
  TClientInput = void,
  THandlerInput = void,
  THandlerOutput = unknown,
  TClientOutput = unknown,
  THasOutputSchema extends boolean = false,
> {
  /** 声明输入校验 Schema（Standard Schema v1 或纯函数）；自动推导客户端入参与处理器 `input` 类型。 */
  input<TSchema extends RpcSchema<any, any>>(
    schema: TSchema,
  ): RpcProcedureBuilder<
    InferRpcInput<TSchema>,
    InferRpcOutput<TSchema>,
    THandlerOutput,
    TClientOutput,
    THasOutputSchema
  >;

  /** 可选声明输出校验 Schema（处理器返回 Schema 输入类型，客户端获得 Schema 校验转换后的输出类型）。 */
  output<TSchema extends RpcSchema<any, any>>(
    schema: TSchema,
  ): RpcProcedureBuilder<
    TClientInput,
    THandlerInput,
    InferRpcInput<TSchema>,
    InferRpcOutput<TSchema>,
    true
  >;

  /** 附加过程级只读元数据（多次调用会浅合并，后声明覆盖先声明）。 */
  meta(
    meta: RpcProcedureMeta,
  ): RpcProcedureBuilder<
    TClientInput,
    THandlerInput,
    THandlerOutput,
    TClientOutput,
    THasOutputSchema
  >;

  /** 挂载过程级拦截器（在全局拦截器内层按注册顺序执行）。 */
  use(
    ...interceptors: readonly RpcInterceptor[]
  ): RpcProcedureBuilder<
    TClientInput,
    THandlerInput,
    THandlerOutput,
    TClientOutput,
    THasOutputSchema
  >;

  /** 定义只读查询过程（支持 GET / POST）。 */
  query<TReturn>(
    handler: RpcUnaryHandler<
      THandlerInput,
      THasOutputSchema extends true ? THandlerOutput : TReturn
    >,
  ): RpcProcedureDefinition<
    "query",
    TClientInput,
    THasOutputSchema extends true ? TClientOutput : Awaited<TReturn>
  >;

  /** 定义写变更过程（仅允许 POST）。 */
  mutation<TReturn>(
    handler: RpcUnaryHandler<
      THandlerInput,
      THasOutputSchema extends true ? THandlerOutput : TReturn
    >,
  ): RpcProcedureDefinition<
    "mutation",
    TClientInput,
    THasOutputSchema extends true ? TClientOutput : Awaited<TReturn>
  >;

  /** 定义服务端流式推送过程（Server Streaming over SSE，返回 `AsyncIterable` / `Iterable`）。 */
  stream<TChunk>(
    handler: RpcStreamHandler<
      THandlerInput,
      THasOutputSchema extends true ? THandlerOutput : TChunk
    >,
  ): RpcProcedureDefinition<
    "stream",
    TClientInput,
    THasOutputSchema extends true ? TClientOutput : TChunk
  >;
}

interface BuilderState {
  readonly inputSchema?: RpcSchema<unknown, unknown>;
  readonly outputSchema?: RpcSchema<unknown, unknown>;
  readonly meta: RpcProcedureMeta;
  readonly interceptors: readonly RpcInterceptor[];
}

function createBuilder<
  TClientInput = void,
  THandlerInput = void,
  THandlerOutput = unknown,
  TClientOutput = unknown,
  THasOutputSchema extends boolean = false,
>(
  state: BuilderState,
): RpcProcedureBuilder<
  TClientInput,
  THandlerInput,
  THandlerOutput,
  TClientOutput,
  THasOutputSchema
> {
  const freezeDef = <TKind extends RpcProcedureKind, TOut>(
    kind: TKind,
    handler: (args: RpcHandlerArgs<any>) => unknown,
  ): RpcProcedureDefinition<TKind, TClientInput, TOut> => {
    if (typeof handler !== "function") {
      throw new RpcConfigurationError(`RPC ${kind} procedure requires a handler function.`);
    }
    return Object.freeze({
      [PROCEDURE_SYMBOL]: true as const,
      kind,
      ...(state.inputSchema !== undefined ? { inputSchema: state.inputSchema } : {}),
      ...(state.outputSchema !== undefined ? { outputSchema: state.outputSchema } : {}),
      meta: Object.freeze({ ...state.meta }),
      interceptors: Object.freeze([...state.interceptors]),
      handler,
    });
  };

  return Object.freeze({
    input<TSchema extends RpcSchema<any, any>>(schema: TSchema) {
      assertRpcSchema(schema, "input");
      return createBuilder<
        InferRpcInput<TSchema>,
        InferRpcOutput<TSchema>,
        THandlerOutput,
        TClientOutput,
        THasOutputSchema
      >({
        ...state,
        inputSchema: schema as RpcSchema<unknown, unknown>,
      });
    },
    output<TSchema extends RpcSchema<any, any>>(schema: TSchema) {
      assertRpcSchema(schema, "output");
      return createBuilder<
        TClientInput,
        THandlerInput,
        InferRpcInput<TSchema>,
        InferRpcOutput<TSchema>,
        true
      >({
        ...state,
        outputSchema: schema as RpcSchema<unknown, unknown>,
      });
    },
    meta(meta: RpcProcedureMeta) {
      if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
        throw new RpcConfigurationError("RPC procedure meta must be a plain object.");
      }
      return createBuilder<
        TClientInput,
        THandlerInput,
        THandlerOutput,
        TClientOutput,
        THasOutputSchema
      >({
        ...state,
        meta: { ...state.meta, ...meta },
      });
    },
    use(...interceptors: readonly RpcInterceptor[]) {
      for (const fn of interceptors) {
        if (typeof fn !== "function") {
          throw new RpcConfigurationError("RPC procedure interceptor must be a function.");
        }
      }
      return createBuilder<
        TClientInput,
        THandlerInput,
        THandlerOutput,
        TClientOutput,
        THasOutputSchema
      >({
        ...state,
        interceptors: [...state.interceptors, ...interceptors],
      });
    },
    query(handler: any) {
      return freezeDef("query", handler) as any;
    },
    mutation(handler: any) {
      return freezeDef("mutation", handler) as any;
    },
    stream(handler: any) {
      return freezeDef("stream", handler) as any;
    },
  });
}

/** 不可变过程定义起点；支持链式 `.input()` / `.output()` / `.meta()` / `.use()` 并终结于 `.query()` / `.mutation()` / `.stream()`。 */
export const defineProcedure: RpcProcedureBuilder = createBuilder({
  meta: Object.freeze({}),
  interceptors: Object.freeze([]),
});

function validateSegment(segment: string, fullPrefix: string): void {
  if (FORBIDDEN_SEGMENTS.has(segment) || !VALID_SEGMENT_RE.test(segment)) {
    const loc = fullPrefix ? `${fullPrefix}.${segment}` : segment;
    throw new RpcConfigurationError(
      `Invalid RPC route segment "${segment}" at "${loc}". Segments must match /^[A-Za-z0-9_-]+$/ and cannot use reserved property names.`,
    );
  }
}

/** 定义并校验一个（可嵌套的）RPC 路由树。 */
export function defineRpcRouter<const TRoutes extends RpcRouterRecord>(
  routes: TRoutes,
): RpcRouter<TRoutes> {
  if (typeof routes !== "object" || routes === null || Array.isArray(routes)) {
    throw new RpcConfigurationError(
      "defineRpcRouter() expects a plain object of procedures or sub-routers.",
    );
  }
  for (const key of Object.keys(routes)) {
    validateSegment(key, "");
    const entry = routes[key];
    if (!isRpcProcedure(entry) && !isRpcRouter(entry)) {
      throw new RpcConfigurationError(
        `Invalid RPC route entry "${key}": expected a procedure created with defineProcedure or a sub-router created with defineRpcRouter().`,
      );
    }
  }
  return Object.freeze({
    [ROUTER_SYMBOL]: true as const,
    routes: Object.freeze({ ...routes }) as TRoutes,
  });
}

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

type PrettifyRoutes<T> = { readonly [K in keyof T]: T[K] } & {};

type MergeRoutes<TRouters extends readonly RpcRouter<any>[]> =
  PrettifyRoutes<
    UnionToIntersection<TRouters[number] extends RpcRouter<infer R> ? R : never>
  > extends infer M extends RpcRouterRecord
    ? M
    : RpcRouterRecord;

/** 合并多个顶层 RPC 路由树（保留精确字面量键类型；若出现重名顶层键则立即抛 `RpcConfigurationError`）。 */
export function mergeRpcRouters<const TRouters extends readonly RpcRouter<any>[]>(
  ...routers: TRouters
): RpcRouter<MergeRoutes<TRouters>> {
  const merged: Record<string, RpcProcedureDefinition<any, any, any> | RpcRouter<any>> = {};
  for (const router of routers) {
    if (!isRpcRouter(router)) {
      throw new RpcConfigurationError(
        "mergeRpcRouters() only accepts routers created with defineRpcRouter().",
      );
    }
    for (const key of Object.keys(router.routes)) {
      if (Object.hasOwn(merged, key)) {
        throw new RpcConfigurationError(
          `Duplicate top-level RPC route key "${key}" when merging routers.`,
        );
      }
      merged[key] = router.routes[key]!;
    }
  }
  return defineRpcRouter(merged) as unknown as RpcRouter<MergeRoutes<TRouters>>;
}

/** 启动期将任意深度的嵌套 `RpcRouter` 预展平为 O(1) `Map<string, CompiledRpcProcedure>`。 */
export function flattenRpcRouter(router: RpcRouter): Map<string, CompiledRpcProcedure> {
  if (!isRpcRouter(router)) {
    throw new RpcConfigurationError("Expected an RpcRouter created with defineRpcRouter().");
  }
  const table = new Map<string, CompiledRpcProcedure>();

  const walk = (node: RpcRouter, prefix: string, depth: number): void => {
    if (depth > 16) {
      throw new RpcConfigurationError(
        `RPC router nesting exceeds maximum depth (16) at "${prefix}".`,
      );
    }
    for (const segment of Object.keys(node.routes)) {
      validateSegment(segment, prefix);
      const fullPath = prefix ? `${prefix}.${segment}` : segment;
      const entry = node.routes[segment]!;
      if (isRpcProcedure(entry)) {
        if (table.has(fullPath)) {
          throw new RpcConfigurationError(`Duplicate RPC procedure path "${fullPath}".`);
        }
        table.set(fullPath, Object.freeze({ path: fullPath, definition: entry }));
      } else if (isRpcRouter(entry)) {
        walk(entry, fullPath, depth + 1);
      } else {
        throw new RpcConfigurationError(`Invalid RPC entry at "${fullPath}".`);
      }
    }
  };

  walk(router, "", 0);
  return table;
}
