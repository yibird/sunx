/**
 * `@sunxjs/rpc` 内部共享实现：
 * `RpcServer`（sunx-rpc 协议）与 `ConnectServer`（Connect / gRPC-Web 协议）共用的
 * 拦截器组合、URL/前缀归一化、取消信号绑定、在途任务跟踪、排空以及事件/观测旁路。
 *
 * 仅供包内引用，不从公共入口导出。
 */
import type { EventBus, ScopeContext } from "@sunxjs/core";
import type {
  RpcCallContext,
  RpcInterceptor,
  RpcObservation,
  RpcObserver,
  RpcProcedureMeta,
  RpcStateKey,
} from "./contracts.ts";
import { RPC_CODES, RpcError, RpcTimeoutError } from "./errors.ts";
import type { RpcEventPayloadMap, RpcProtocolKind } from "./events.ts";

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

/** 从任意 URL 字符串中提取 pathname（不依赖 `new URL()`，避免每次请求解析完整 URL）。 */
export function extractPathname(url: string): string {
  const schemeEnd = url.indexOf("://");
  const pathStart = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  const queryIdx = url.indexOf("?", pathStart);
  const hashIdx = url.indexOf("#", pathStart);
  let end = url.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return url.slice(pathStart, end) || "/";
}

/**
 * 归一化挂载前缀：去空白、`""` / `"/"` 归一为 `""`、补齐前导 `/`、去掉尾部 `/`。
 * 各协议自行决定缺省值与合法性校验，本函数只负责共用的形态归一化。
 */
export function normalizePrefixCore(prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed.length === 0 || trimmed === "/") return "";
  const leading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return leading.replace(/\/+$/, "");
}

/** 从 URL 查询串读取单个参数（不解析完整 URL）。 */
export function extractQueryParam(url: string, name: string): string | null {
  const queryIdx = url.indexOf("?");
  if (queryIdx === -1) return null;
  const hashIdx = url.indexOf("#", queryIdx);
  const query = hashIdx === -1 ? url.slice(queryIdx + 1) : url.slice(queryIdx + 1, hashIdx);
  return new URLSearchParams(query).get(name);
}

/**
 * 把外部取消信号与超时合并到 `controller` 上，返回幂等清理函数。
 * 超时触发时以 `RpcTimeoutError` 作为中止原因，便于上层区分超时与主动取消。
 */
export function bindAbort(
  controller: AbortController,
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): () => void {
  const cleanups: Array<() => void> = [];
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      const onAbort = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => externalSignal.removeEventListener("abort", onAbort));
    }
  }
  if (timeoutMs > 0) {
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new RpcTimeoutError(timeoutMs));
      }
    }, timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    cleanups.push(() => clearTimeout(timer));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

/** 登记在途调用/流；任务 settled 后自动从两个集合中移除。 */
export function trackActive(
  activeControllers: Set<AbortController>,
  activeWork: Set<Promise<unknown>>,
  controller: AbortController,
  work: Promise<unknown>,
): void {
  activeControllers.add(controller);
  activeWork.add(work);
  void work.then(
    () => {
      activeControllers.delete(controller);
      activeWork.delete(work);
    },
    () => {
      activeControllers.delete(controller);
      activeWork.delete(work);
    },
  );
}

/**
 * 中止所有在途控制器并等待在途任务收敛（受 `timeoutMs` 保护）。
 * 生命周期状态迁移由调用方负责，这里只做共用的中止 + 等待。
 */
export async function drainActiveWork(args: {
  readonly activeControllers: Set<AbortController>;
  readonly activeWork: Set<Promise<unknown>>;
  readonly timeoutMs: number;
  readonly reason: Error;
}): Promise<void> {
  for (const ac of args.activeControllers) {
    if (!ac.signal.aborted) ac.abort(args.reason);
  }
  if (args.activeWork.size === 0) return;

  const pending = Promise.allSettled([...args.activeWork]);
  if (args.timeoutMs <= 0) {
    await pending;
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, args.timeoutMs);
        if (typeof (timer as { unref?: () => void }).unref === "function") {
          (timer as { unref: () => void }).unref();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
      if (res && typeof (res as Promise<unknown>).catch === "function") {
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
}): RpcCallContext {
  let state: Map<symbol, unknown> | undefined;
  return {
    procedure: args.procedure,
    kind: args.kind,
    protocol: args.protocol,
    request: args.request,
    headers: args.headers,
    responseHeaders: args.responseHeaders,
    signal: args.signal,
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
