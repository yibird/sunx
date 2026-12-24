import { LifecycleError } from "./error.ts";
import { createToken } from "./token.ts";
import { isFunc } from "./internal/is.ts";

/** 应用状态；状态转换由 Application 控制，关闭后不能重新初始化或解析。 */
export type ApplicationState =
  | "created"
  | "initializing"
  | "initialized"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

/** 应用级就绪与取消通知。回调必须同步；抛错会中止当前启动并回滚。 */
export interface ApplicationLifecycle {
  /** 初始化/启动失败或开始停止/关闭时同步中止。 */
  readonly signal: AbortSignal;
  /** 所有 bootstrap 与 ready 钩子成功后按注册顺序通知；已就绪则立即通知，已中止则忽略。 */
  onReady(callback: () => void): () => void;
}

/** 注入应用级生命周期信号的保留 Token；所有模块可见。 */
export const APPLICATION_LIFECYCLE = createToken<ApplicationLifecycle>(
  "sunx:application-lifecycle",
);

/**
 * 生命周期钩子只对容器创建并持有的 Singleton 实例执行，按依赖顺序初始化、逆序销毁。
 * 钩子可以同步或异步返回；同一实例的销毁流程至多执行一次。
 */
export interface OnModuleInit {
  /** 在 `app.init()` 阶段所有 eager Singleton 创建完成后按依赖顺序执行。 */
  onModuleInit(): void | Promise<void>;
}

/** 在 `app.start()` 第一阶段执行，适合连接外部资源、发现路由与准备后台任务。 */
export interface OnApplicationBootstrap {
  onApplicationBootstrap(): void | Promise<void>;
}

/**
 * 所有 onApplicationBootstrap 成功后、ApplicationLifecycle.onReady 回调之前执行。
 * 适合启动调度器、后台消费者等“依赖全部 bootstrap 完成”的工作。
 */
export interface OnApplicationReady {
  onApplicationReady(): void | Promise<void>;
}

/** 在 `app.stop()` 或 `app.close()` 第一阶段按逆创建顺序执行，适合排空请求与停止接收新任务。 */
export interface OnApplicationShutdown {
  onApplicationShutdown(): void | Promise<void>;
}

/** 在 `app.close()` 阶段所有作用域释放后按逆创建顺序执行，用于释放模块级资源。 */
export interface OnModuleDestroy {
  onModuleDestroy(): void | Promise<void>;
}

/**
 * 显式释放接口。作用域内的 Scoped / Transient 实例在该 ScopeContext 释放时调用；
 * Singleton 实例在 Application 关闭时调用，执行顺序与创建顺序相反。
 * 容器也兼容标准 `[Symbol.asyncDispose]()` / `[Symbol.dispose]()` 作为回退释放钩子（`dispose()` 优先）。
 */
export interface Disposable {
  dispose(): void | Promise<void>;
}

/** 管理单个应用的就绪回调队列和关闭信号。 */
export function createApplicationLifecycle(onReadyFailure: (cause: unknown) => void) {
  const lifecycleController = new AbortController();
  const NOOP = (): void => {};
  const readyCallbacks: Array<{ callback: () => void; active: boolean }> = [];
  let ready = false;
  /** 同步触发应用取消信号并丢弃所有待执行就绪回调（初始化/启动失败及停止/关闭前均调用）。 */
  const abortLifecycle = (): void => {
    ready = false;
    readyCallbacks.length = 0;
    if (!lifecycleController.signal.aborted) lifecycleController.abort();
  };
  /**
   * 按注册顺序同步执行全部 `onReady` 回调；若回调期间重入注册新回调，仍按队列顺序执行。
   * 任一回调抛错时立即中止生命周期信号、上报诊断并包装为 `LifecycleError`。
   */
  const notifyReady = (): void => {
    try {
      while (readyCallbacks.length > 0) {
        const batch = readyCallbacks.splice(0);
        for (const entry of batch) {
          if (entry.active) entry.callback();
        }
      }
      ready = true;
    } catch (cause) {
      abortLifecycle();
      onReadyFailure(cause);
      throw new LifecycleError("onReady", undefined, cause);
    }
  };
  const lifecycle: ApplicationLifecycle = Object.freeze({
    signal: lifecycleController.signal,
    onReady(callback: () => void): () => void {
      if (!isFunc(callback)) throw new TypeError("onReady requires a function.");
      if (lifecycleController.signal.aborted) return () => {};
      if (ready) {
        callback();
        return () => {};
      }
      const entry = { callback, active: true };
      readyCallbacks.push(entry);
      return () => {
        entry.active = false;
        entry.callback = NOOP;
      };
    },
  });

  return { lifecycle, abortLifecycle, notifyReady };
}
