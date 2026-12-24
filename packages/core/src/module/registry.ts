// @sunxjs/transform-ignore
import type { Config } from "../config/config.ts";
import type { InjectionToken, ModuleInput } from "../contracts.ts";
import type { ScopeContext, ScopeKind } from "../scope.ts";
import { createToken } from "../token.ts";
import type { RuntimeConstructor } from "./graph.ts";
import { isArray } from "../internal/is.ts";

/** 模块上下文解析句柄：只能访问该模块的可见 Provider，不暴露容器内部。 */
export interface ModuleRef {
  readonly name: string;
  /** 同步读取已落定的 Singleton/Value；异步创建、Scoped、Transient 请用 `resolve()` 或作用域。 */
  get(token: typeof Config): Config;
  get<T>(token: InjectionToken<T>): T;
  resolve(token: typeof Config): Promise<Config>;
  resolve<T>(token: InjectionToken<T>): Promise<T>;
  /** 创建具有该模块可见性的请求/任务作用域；默认 kind 为 request。 */
  createScope(kind?: ScopeKind): ScopeContext;
}

/** 编译后仍保持类声明信息的只读描述，不会创建实例。 */
export interface ClassProviderDescriptor {
  readonly module: ModuleInput;
  readonly token: InjectionToken;
  readonly ctor: RuntimeConstructor;
}

/** 框架集成包使用的窄模块注册表；业务代码不应把它当作 Service Locator。 */
export interface ModuleRegistry {
  module(definition: ModuleInput): ModuleRef;
  /** 按依赖图顺序列出 class Provider（含 lazy/scoped/transient），不创建实例。 */
  classProviders(): readonly ClassProviderDescriptor[];
  /** 返回当前容器中已落定的 Singleton/Value 对象引用（不会触发 lazy Provider 创建）。 */
  settledSingletons?(): readonly unknown[];
}

/** 注入模块注册表的保留 Token；所有模块可见，应用编译完成后可用。 */
export const MODULES = createToken<ModuleRegistry>("sunx:modules");

function readClassProviders(
  source: ModuleRegistry | readonly ClassProviderDescriptor[],
): readonly ClassProviderDescriptor[] {
  return isArray(source)
    ? (source as readonly ClassProviderDescriptor[])
    : (source as ModuleRegistry).classProviders();
}

/**
 * 检索声明了目标 class Provider 的全部唯一模块列表，按依赖图编译顺序排列且不触发实例创建。
 * 默认按 `descriptor.token === target` 匹配；设置 `matchConstructor: true` 时同时兼容按 `descriptor.ctor` 匹配。
 */
export function findClassProviderModules(
  source: ModuleRegistry | readonly ClassProviderDescriptor[],
  target: InjectionToken,
  options?: { readonly matchConstructor?: boolean },
): readonly ModuleInput[] {
  const descriptors = readClassProviders(source);
  const matchConstructor = options?.matchConstructor === true;
  const seen = new Set<ModuleInput>();
  const result: ModuleInput[] = [];
  for (const descriptor of descriptors) {
    if (descriptor.token !== target && (!matchConstructor || descriptor.ctor !== target)) continue;
    if (!seen.has(descriptor.module)) {
      seen.add(descriptor.module);
      result.push(descriptor.module);
    }
  }
  return Object.freeze(result);
}

/**
 * 一次性按 Token 构建 `token → 声明模块列表` 只读索引，供 HTTP / Schedule / Queue 等集成包批量推断归属模块。
 */
export function indexClassProviderModules(
  source: ModuleRegistry | readonly ClassProviderDescriptor[],
): ReadonlyMap<InjectionToken, readonly ModuleInput[]> {
  const descriptors = readClassProviders(source);
  const mutable = new Map<InjectionToken, ModuleInput[]>();
  for (const descriptor of descriptors) {
    const existing = mutable.get(descriptor.token);
    if (existing === undefined) {
      mutable.set(descriptor.token, [descriptor.module]);
    } else if (!existing.includes(descriptor.module)) {
      existing.push(descriptor.module);
    }
  }
  const index = new Map<InjectionToken, readonly ModuleInput[]>();
  for (const [token, modules] of mutable) {
    index.set(token, Object.freeze(modules));
  }
  return index;
}
