import type { Config } from "./config/config.ts";
import type { InjectionToken } from "./contracts.ts";

/** 作用域用途仅用于诊断和上层集成（HTTP 请求、调度任务或自定义边界）。 */
export type ScopeKind = "request" | "job" | "custom";

/**
 * 一次短生命周期实例的缓存与释放边界。Scoped 实例只能从创建它的上下文解析；
 * `dispose()` 幂等，会等待进行中的创建并逆序释放本上下文拥有的实例，不影响其他作用域或 Singleton。
 */
export interface ScopeContext {
  readonly id: string | number | symbol;
  readonly kind: ScopeKind;
  resolve(token: typeof Config): Promise<Config>;
  resolve<T>(token: InjectionToken<T>): Promise<T>;
  dispose(): Promise<void>;
  /** 标准异步释放协议（支持 `await using scope = app.createScope()`），等价于 `dispose()`。 */
  [Symbol.asyncDispose](): Promise<void>;
}
