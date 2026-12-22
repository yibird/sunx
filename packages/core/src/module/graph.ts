// @sunxjs/transform-ignore
import type { InjectionToken, ModuleInput, ProviderScope } from "../contracts.ts";

export type Recipe =
  | { kind: "value"; value: unknown }
  | { kind: "alias" }
  | { kind: "create"; from: "class"; ctor: new (...args: never[]) => unknown }
  | { kind: "create"; from: "factory"; make(args: unknown[]): unknown | Promise<unknown> };

export type RuntimeConstructor = new (...args: never[]) => unknown;
export type ProviderStrategy = "value" | "alias" | "singleton" | "scoped" | "transient";

/** 编译后的构造参数：Token 与是否允许缺失。位置即构造/工厂参数位置。 */
export interface CompiledInput {
  readonly token: InjectionToken;
  readonly optional: boolean;
}

export interface CompiledProvider {
  readonly token: InjectionToken;
  /** 编译期预拼接的可读全名（`<ModuleName>.<TokenName>`），避免运行时热路径重复拼字符串。 */
  readonly name: string;
  readonly module: CompiledModule;
  readonly inputs: readonly CompiledInput[];
  /** 与 `inputs` 等长；可选依赖缺失时对应位置为 undefined。 */
  readonly dependencies: (CompiledProvider | undefined)[];
  /** 链接完成后解析为有效作用域；Alias 继承目标的 Scope。 */
  scope: ProviderScope;
  /** 仅对 Singleton 的 class/factory 有意义；false 表示首次解析时创建。 */
  readonly eager: boolean;
  /** 编译期确定的热路径分发策略，避免运行时重复判断 recipe + scope。 */
  readonly strategy: ProviderStrategy;
  readonly recipe: Recipe;
}

export interface CompiledModule {
  readonly name: string;
  /** 编译该模块所对应的定义对象；内建 Core 模块没有用户定义。 */
  readonly definition?: ModuleInput;
  /** 是否为受控全局模块（导出对所有模块可见，但不覆盖本地声明与显式导入）。 */
  readonly global?: boolean;
  readonly local: Map<InjectionToken, CompiledProvider>;
  readonly visible: Map<InjectionToken, CompiledProvider>;
  readonly exported: Map<InjectionToken, CompiledProvider>;
  readonly imports: CompiledModule[];
}

export class CompiledProviderRecord implements CompiledProvider {
  readonly dependencies: (CompiledProvider | undefined)[];

  constructor(
    readonly token: InjectionToken,
    readonly name: string,
    readonly module: CompiledModule,
    readonly inputs: readonly CompiledInput[],
    public scope: ProviderScope,
    readonly eager: boolean,
    readonly strategy: ProviderStrategy,
    readonly recipe: Recipe,
  ) {
    this.dependencies = [];
  }
}

export class CompiledModuleRecord implements CompiledModule {
  readonly local: Map<InjectionToken, CompiledProvider>;
  readonly visible: Map<InjectionToken, CompiledProvider>;
  readonly exported: Map<InjectionToken, CompiledProvider>;

  constructor(
    readonly name: string,
    readonly definition: ModuleInput | undefined,
    readonly global: boolean,
    readonly imports: CompiledModule[],
  ) {
    this.local = new Map();
    this.visible = new Map();
    this.exported = new Map();
  }
}

export interface CompiledGraph {
  readonly root: CompiledModule;
  readonly modules: readonly CompiledModule[];
  readonly order: readonly CompiledProvider[];
  readonly definitions: ReadonlyMap<ModuleInput, CompiledModule>;
  readonly mock?: (token: InjectionToken) => CompiledProvider | undefined;
}
