import type { EventBus, ScopeContext } from "@sunxjs/core";
import type {
  RpcCallContext,
  RpcInterceptor,
  RpcObservation,
  RpcObserver,
  RpcProcedureMeta,
  RpcStateKey,
} from "./contracts.ts";
import { RPC_CODES } from "./status.ts";
import { RpcError } from "./errors.ts";
import type { RpcEventPayloadMap, RpcProtocolKind } from "./events.ts";
import { isFunc } from "@sunxjs/core/internal";

/** 洋葱拦截器组合：保证 `next()` 只能被调用一次，并保证同步抛错被转为 rejected promise。 */
export function composeInterceptors<T>(
  interceptors: readonly RpcInterceptor[],
  ctx: RpcCallContext,
  terminal: () => Promise<T>,
): Promise<T> {
  if (interceptors.length === 0) return terminal();
  let index = -1;
  const dispatch = (i: number): Promise<T> => {
    if (i <= index) {
      return Promise.reject(
        new RpcError(RPC_CODES.Internal, "RPC interceptor invoked next() multiple times."),
      );
    }
    index = i;
    const fn = interceptors[i];
    if (!fn) return terminal();
    try {
      return Promise.resolve(fn(ctx, () => dispatch(i + 1)));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return dispatch(0);
}

/** 旁路事件发布：EventBus 故障绝不影响 RPC 主流程。 */
export function emitRpcEvent<K extends keyof RpcEventPayloadMap>(
  events: EventBus<RpcEventPayloadMap> | undefined,
  event: K,
  payload: RpcEventPayloadMap[K],
): void {
  if (!events) return;
  try {
    (events as unknown as EventBus).emit(event, Object.freeze(payload));
  } catch {
    // 旁路事件隔离
  }
}

/** 旁路观测通知：逐个观测器隔离异常，异步返回值的拒绝也被吞掉。 */
export function notifyRpcObservers(
  observers: readonly RpcObserver[],
  observation: RpcObservation,
): void {
  if (observers.length === 0) return;
  const frozen = Object.freeze(observation);
  for (const observer of observers) {
    try {
      const res = observer.onCall?.(frozen);
      if (res && isFunc((res as Promise<unknown>).catch)) {
        void (res as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // 旁路观测隔离
    }
  }
}

/** 构造每请求 `RpcCallContext`（懒创建作用域 + 类型化状态字典）。 */
export function createRpcCallContext(args: {
  readonly procedure: string;
  readonly kind: "query" | "mutation" | "stream";
  readonly protocol: RpcProtocolKind;
  readonly request: Request;
  readonly headers: Headers;
  readonly responseHeaders: Headers;
  readonly signal: AbortSignal;
  readonly meta: RpcProcedureMeta;
  readonly httpContext?: unknown;
  readonly getScope: () => ScopeContext;
  readonly getSignal?: () => AbortSignal;
}): RpcCallContext {
  let state: Map<symbol, unknown> | undefined;
  let cachedSignal: AbortSignal | undefined = args.getSignal ? undefined : args.signal;
  return {
    procedure: args.procedure,
    kind: args.kind,
    protocol: args.protocol,
    request: args.request,
    headers: args.headers,
    responseHeaders: args.responseHeaders,
    get signal(): AbortSignal {
      return (cachedSignal ??= args.getSignal ? args.getSignal() : args.signal);
    },
    meta: args.meta,
    ...(args.httpContext !== undefined ? { httpContext: args.httpContext } : {}),
    get scope(): ScopeContext {
      return args.getScope();
    },
    get<T>(key: RpcStateKey<T>): T | undefined {
      return state?.get(key) as T | undefined;
    },
    set<T>(key: RpcStateKey<T>, value: T): void {
      if (!state) state = new Map();
      state.set(key, value);
    },
  };
}
