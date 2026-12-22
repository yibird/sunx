import type { Config } from "../config/config.ts";
import type { InjectionToken } from "../contracts.ts";
import { InjectionContextError } from "../error.ts";
import type { CompiledModule } from "../module/graph.ts";
import { getTokenName } from "../token.ts";

/** Injector 提供给构造期 inject() 的最小能力；scope 由 Injector 内部解释。 */
export interface InjectionHost {
  resolveInjected<T>(
    module: CompiledModule,
    token: InjectionToken<T>,
    scope: unknown,
    optional?: boolean,
  ): T | undefined;
}

/** `inject(token, options)` 的可选配置。 */
export interface InjectOptions {
  /** 为 `true` 时，若目标 Token 未注册或未由导入模块导出，则返回 `undefined` 而非抛错。 */
  readonly optional?: boolean;
}

const stack: unknown[] = [];
let host: InjectionHost | undefined;
let module: CompiledModule | undefined;
let scope: unknown;
let active = false;

/** 内部入口：进入一次类构造的注入上下文；用栈保存/恢复，避免每次构造分配闭包和对象。 */
export function enterInjection(
  nextHost: InjectionHost,
  nextModule: CompiledModule,
  nextScope: unknown,
): void {
  stack.push(host, module, scope, active);
  host = nextHost;
  module = nextModule;
  scope = nextScope;
  active = true;
}

export function leaveInjection(): void {
  active = stack.pop() as boolean;
  scope = stack.pop();
  module = stack.pop() as CompiledModule | undefined;
  host = stack.pop() as InjectionHost | undefined;
}

/**
 * 在类字段初始化或构造函数中同步读取当前模块可见的 Token。
 *
 * 这是显式逃生口，不是自动属性注入：字段依赖不进入编译期依赖图，因此不参与启动期的
 * 可见性、Scope 规则和循环校验；只能在容器同步构造类实例期间使用，工厂中不可用。
 * 异步创建、Transient、缺少 Scoped 上下文会抛错。优先使用构造函数参数或 Provider 的
 * 显式 `inject` 数组；这里仅适合接口、第三方类等无法在构造参数中表达的 Token。
 */
export function inject(token: typeof Config): Config;
export function inject(
  token: typeof Config,
  options: { readonly optional: true },
): Config | undefined;
export function inject(token: typeof Config, options?: InjectOptions): Config;
export function inject<T>(token: InjectionToken<T>): T;
export function inject<T>(
  token: InjectionToken<T>,
  options: { readonly optional: true },
): T | undefined;
export function inject<T>(token: InjectionToken<T>, options?: InjectOptions): T;
export function inject<T>(token: InjectionToken<T>, options?: InjectOptions): T | undefined {
  if (!active || host === undefined || module === undefined)
    throw new InjectionContextError(getTokenName(token));
  return host.resolveInjected(module, token, scope, options?.optional === true);
}
