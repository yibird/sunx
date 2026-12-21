// @sunxjs/transform-ignore
import type { Config } from "./config/config.ts";
import type {
  CheckedModule,
  Constructor,
  DynamicModule,
  InjectionToken,
  ModuleDefinition,
  ModuleExport,
  ModuleInput,
  ModuleConstructor,
  ModuleOverride,
  Provider,
  ProviderDependency,
  ProviderLike,
  ProviderMocker,
  ProviderScope,
} from "./contracts.ts";
import {
  CircularDependencyError,
  ModuleCircularDependencyError,
  ModuleDefinitionError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderRegistrationError,
  ScopeViolationError,
} from "./error.ts";
import { readClassDependencies } from "./metadata.ts";
import type { ScopeContext, ScopeKind } from "./scope.ts";
import {
  createToken,
  getTokenName,
  isConstructor,
  isOptionalDependency,
  isToken,
} from "./token.ts";

/** 保留模块定义的类型和对象身份；重复导入同一对象会共享模块，调用本函数不会注册或创建实例。 */
export function defineModule<const T extends ModuleDefinition>(
  definition: T & CheckedModule<T>,
): T {
  return definition;
}

/** 跨包识别 `@Module` 装饰器；值是带 version 的冻结元数据。 */
export const MODULE_METADATA = Symbol.for("sunx:module");
/** 跨包识别 `@Global()` 受控全局模块装饰器。 */
export const GLOBAL_MODULE_METADATA = Symbol.for("sunx:module:global");

/** 类模块可声明的字段；模块名直接使用类名，避免类名与 name 字段漂移。 */
export interface ModuleOptions {
  /** 受控全局模块：显式导出的 Token 对应用内所有模块可见（优先级：本地 > 显式导入 > 全局 > Core 内建）。 */
  readonly global?: boolean;
  readonly imports?: readonly ModuleInput[];
  readonly providers?: readonly ProviderLike[];
  readonly exports?: readonly ModuleExport[];
}

function isGlobalClass(value: unknown): boolean {
  return (
    typeof value === "function" &&
    Object.getOwnPropertyDescriptor(value, GLOBAL_MODULE_METADATA)?.value === true
  );
}

/**
 * 将 `@Module` 类标记为受控全局模块：其显式 `exports` 对应用内所有模块可见。
 * 可与 `@Module(...)` 任意顺序叠加，亦可被动态模块显式传 `global: false` 覆盖。
 */
export function Global(): <T extends ModuleConstructor>(
  target: T,
  _context?: ClassDecoratorContext,
) => T {
  return <T extends ModuleConstructor>(target: T, _context?: ClassDecoratorContext): T => {
    if (typeof target !== "function" || !isConstructor(target)) {
      throw new ModuleDefinitionError("@Global can only decorate a class.");
    }
    if (Object.hasOwn(target, GLOBAL_MODULE_METADATA)) return target;
    Object.defineProperty(target, GLOBAL_MODULE_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
    });
    return target;
  };
}

/** 可放入 imports/exports/modules 的模块类；运行时必须由 `@Module` 装饰。 */
export type ModuleClass = ModuleConstructor;

interface ModuleClassMetadata {
  readonly version: 1;
  readonly definition: ModuleDefinition;
}

/** 读取类自身的 `@Module` 元数据（不沿原型链继承）；普通对象与未装饰类返回 undefined。 */
function moduleClassDefinition(value: unknown): ModuleDefinition | undefined {
  if (typeof value !== "function") return undefined;
  const metadata = Object.getOwnPropertyDescriptor(value, MODULE_METADATA)?.value as
    Partial<ModuleClassMetadata> | undefined;
  return metadata?.version === 1 && metadata.definition ? metadata.definition : undefined;
}

/** 读取普通模块对象或 `@Module` 类的字段视图；不改变模块身份。 */
export function readModuleDefinition(input: ModuleInput): ModuleDefinition {
  const classDefinition = moduleClassDefinition(input);
  if (classDefinition) return classDefinition;
  if (input && typeof input === "object" && !Array.isArray(input)) return input as ModuleDefinition;
  throw new ModuleDefinitionError(
    "Expected a module definition or a class decorated with @Module.",
  );
}

/**
 * 类形式的模块声明。模块身份仍是类引用，导入同一个类只编译一次。
 * 静态 `imports/providers/exports` 由装饰器提供，因此类值可直接作为 ModuleDefinition 使用。
 *
 * ```ts
 * @Module({ providers: [UserService, UsersController] })
 * class UsersModule {}
 *
 * const app = createApp(UsersModule);
 * ```
 */
export function Module<const O extends ModuleOptions = {}>(
  options: O & CheckedModule<O> = {} as O & CheckedModule<O>,
): <T extends ModuleConstructor>(target: T, _context?: ClassDecoratorContext) => T {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new ModuleDefinitionError("Module options must be an object.");
  }
  const definition = options as ModuleDefinition;
  if (definition.global !== undefined && typeof definition.global !== "boolean") {
    throw new ModuleDefinitionError("Module global option must be a boolean.");
  }
  for (const field of ["imports", "providers", "exports"] as const) {
    if (definition[field] !== undefined && !Array.isArray(definition[field])) {
      throw new ModuleDefinitionError(`Expected ${field} array in @Module options.`);
    }
  }
  return <T extends ModuleConstructor>(target: T, _context?: ClassDecoratorContext): T => {
    if (typeof target !== "function" || !isConstructor(target)) {
      throw new ModuleDefinitionError("@Module can only decorate a class.");
    }
    // 仅检查类自有属性，允许子类独立使用 `@Module` 装饰。
    if (Object.hasOwn(target, MODULE_METADATA)) {
      throw new ModuleDefinitionError(
        `Class "${target.name || "<anonymous>"}" is already decorated with @Module.`,
      );
    }
    Object.defineProperty(target, MODULE_METADATA, {
      value: Object.freeze({ version: 1, definition } satisfies ModuleClassMetadata),
      enumerable: false,
      configurable: false,
    });
    for (const field of ["imports", "providers", "exports"] as const) {
      const existing = Object.getOwnPropertyDescriptor(target, field);
      if (existing && existing.configurable === false) {
        throw new ModuleDefinitionError(
          `Class "${target.name || "<anonymous>"}" has a non-configurable static ${field} member; cannot apply @Module.`,
        );
      }
      Object.defineProperty(target, field, {
        get: () => definition[field],
        enumerable: false,
        configurable: true,
      });
    }
    return target;
  };
}

type Recipe =
  | { kind: "value"; value: unknown }
  | { kind: "alias" }
  | { kind: "create"; from: "class"; ctor: new (...args: never[]) => unknown }
  | { kind: "create"; from: "factory"; make(args: unknown[]): unknown | Promise<unknown> };

type RuntimeConstructor = new (...args: never[]) => unknown;
export type ProviderStrategy = "value" | "alias" | "singleton" | "scoped" | "transient";

/** 模块的可读名称：显式 name 优先，`@Module` 类使用类名。 */
function moduleName(
  identity: ModuleInput | undefined,
  definition: ModuleDefinition | undefined,
): string {
  if (definition?.name !== undefined) return definition.name;
  if (typeof identity === "function") return (identity as { name?: string }).name || "<anonymous>";
  return "<anonymous>";
}
const STARTUP_HOOKS = ["onModuleInit", "onApplicationBootstrap", "onApplicationReady"] as const;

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
  return Array.isArray(source)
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

/** 返回 Provider 在诊断和错误路径中的稳定名称（编译期已缓存）。 */
export function providerName(p: CompiledProvider): string {
  return p.name;
}

/** 无异常快速查找：返回可见 Provider，或标明是未导出私有 Provider 还是完全缺失。 */
export function tryLookup(
  module: CompiledModule,
  token: InjectionToken,
):
  | { readonly found: true; readonly provider: CompiledProvider; readonly privateOwner: undefined }
  | {
      readonly found: false;
      readonly provider: undefined;
      readonly privateOwner: CompiledModule | undefined;
    } {
  const provider = module.visible.get(token);
  if (provider) return { found: true, provider, privateOwner: undefined };
  const privateOwner = module.imports.find((m) => m.local.has(token));
  return { found: false, provider: undefined, privateOwner };
}

/** 在模块的可见范围内查找 Provider；导入但未导出的 Token 会得到专门的错误。 */
export function lookup(
  module: CompiledModule,
  token: InjectionToken,
  stack: readonly CompiledProvider[],
): CompiledProvider {
  const result = tryLookup(module, token);
  if (result.found) return result.provider;
  const name = getTokenName(token);
  const path = [...stack.map(providerName), `${module.name}.${name}`];
  if (result.privateOwner) {
    throw new ProviderNotExportedError(name, module.name, path, result.privateOwner.name);
  }
  throw new ProviderNotFoundError(name, module.name, path);
}

function isDependencyInput(value: unknown): value is ProviderDependency {
  return isToken(value) || isOptionalDependency(value);
}

function toCompiledInput(input: ProviderDependency): CompiledInput {
  return isToken(input)
    ? { token: input, optional: false }
    : { token: input.token, optional: true };
}

/** 校验单条 Provider 定义的结构、字段组合以及 `inject` 数量下界；编译期快速失败。 */
function validateProvider(p: Provider, moduleName: string): void {
  const fail = (detail: string): never => {
    throw new ProviderRegistrationError(`Invalid provider in module "${moduleName}": ${detail}.`);
  };
  if (!p || typeof p !== "object" || !isToken(p.provide))
    fail("expected a class, string or symbol token");
  // 直接计数四个 recipe 字段，避免为每个 Provider 分配临时数组。
  const hasClass = Object.hasOwn(p, "useClass");
  const hasFactory = Object.hasOwn(p, "useFactory");
  const hasAlias = Object.hasOwn(p, "useAlias");
  const hasValue = Object.hasOwn(p, "useValue");
  if ((hasClass ? 1 : 0) + (hasFactory ? 1 : 0) + (hasAlias ? 1 : 0) + (hasValue ? 1 : 0) !== 1) {
    fail("specify exactly one provider kind");
  }
  if (
    "scope" in p &&
    p.scope !== undefined &&
    p.scope !== "singleton" &&
    p.scope !== "scoped" &&
    p.scope !== "transient"
  ) {
    fail("scope must be singleton, scoped or transient");
  }
  if ((hasValue || hasAlias) && "scope" in p && p.scope !== undefined) {
    fail("scope is only supported on class and factory providers");
  }
  if ("eager" in p && p.eager !== undefined) {
    if (typeof p.eager !== "boolean") fail("eager must be a boolean");
    if (!hasClass && !hasFactory) fail("eager is only supported on class and factory providers");
    if ("scope" in p && p.scope !== undefined && p.scope !== "singleton")
      fail("eager is only supported on singleton providers");
  }
  if ("inject" in p && p.inject !== undefined) {
    if (!hasClass && !hasFactory) fail("inject is only supported on class and factory providers");
    if (!Array.isArray(p.inject)) fail("inject must contain only tokens or optional dependencies");
    // 按索引检查 `Object.hasOwn`，拒绝稀疏数组空洞且不分配临时副本。
    for (let i = 0; i < p.inject.length; i++) {
      if (!Object.hasOwn(p.inject, i) || !isDependencyInput(p.inject[i])) {
        fail("inject must contain only tokens or optional dependencies");
      }
    }
  }
  if (hasAlias && !isToken((p as { useAlias: unknown }).useAlias)) fail("invalid alias token");
  if ("useClass" in p) {
    if (!isConstructor(p.useClass)) fail("invalid useClass constructor");
    if (p.inject !== undefined && p.inject.length < p.useClass.length)
      fail(`missing inject tokens for ${getTokenName(p.provide)}`);
  }
  if ("useFactory" in p) {
    if (typeof p.useFactory !== "function") fail("expected a factory function");
    if ((p.inject?.length ?? 0) < p.useFactory.length)
      fail(`missing inject tokens for ${getTokenName(p.provide)}`);
  }
}

/**
 * 先按模块定义的对象身份建立可见性索引，再从每个 Provider 的声明模块连接依赖并检查循环。
 * 本地声明优先于导入；没有本地声明时，若两个导入为同一个 Token 提供了不同的 Provider，则报告歧义。
 * `overrides` 在声明处替换 Provider，只影响本次编译，并在编译结束时校验每个覆盖 Token 确实存在。
 * 带 `module` 字段的动态模块会把基础定义的 imports / providers / exports 合并进当前实例。
 */
export class ModuleCompiler {
  private readonly modules = new Map<ModuleInput, CompiledModule>();
  private readonly moduleOrder: CompiledModule[] = [];
  private readonly importing = new Set<ModuleInput>();
  private readonly metadata = new WeakMap<RuntimeConstructor, readonly ProviderDependency[]>();
  private readonly overrides = new Map<InjectionToken, ProviderLike>();
  private readonly usedOverrides = new Set<InjectionToken>();
  private readonly moduleOverrides = new Map<ModuleInput, ModuleInput>();
  private readonly usedModuleOverrides = new Set<ModuleInput>();
  private readonly mocker: ProviderMocker | undefined;
  private readonly mockedProviders = new Map<InjectionToken, CompiledProvider>();
  private readonly rootTokens = new Set<InjectionToken>();

  constructor(
    overrides: readonly ProviderLike[] = [],
    options: {
      readonly moduleOverrides?: readonly ModuleOverride[];
      readonly mocker?: ProviderMocker;
    } = {},
  ) {
    for (const raw of overrides) {
      const token = typeof raw === "function" ? raw : (raw as Provider | undefined)?.provide;
      if (!isToken(token))
        throw new ProviderRegistrationError(
          "Invalid override provider: expected a class, string or symbol token.",
        );
      if (this.overrides.has(token))
        throw new ProviderRegistrationError(`Duplicate override token "${getTokenName(token)}".`);
      this.overrides.set(token, raw);
    }
    if (options.moduleOverrides !== undefined) {
      if (!Array.isArray(options.moduleOverrides)) {
        throw new ModuleDefinitionError("moduleOverrides must be an array.");
      }
      for (const item of options.moduleOverrides) {
        if (!item || typeof item !== "object") {
          throw new ModuleDefinitionError(
            "Invalid module override: expected { target, replacement }.",
          );
        }
        readModuleDefinition(item.target);
        readModuleDefinition(item.replacement);
        if (item.target === item.replacement) {
          throw new ModuleDefinitionError(
            "Invalid module override: target and replacement cannot be the same module.",
          );
        }
        if (this.moduleOverrides.has(item.target)) {
          const def = readModuleDefinition(item.target);
          throw new ModuleDefinitionError(
            `Duplicate module override target "${moduleName(item.target, def)}".`,
          );
        }
        this.moduleOverrides.set(item.target, item.replacement);
      }
    }
    if (options.mocker !== undefined && typeof options.mocker !== "function") {
      throw new TypeError("Application mocker option must be a function.");
    }
    this.mocker = options.mocker;
  }

  private resolveModuleOverride(def: ModuleInput): {
    effective: ModuleInput;
    matchedKey?: ModuleInput;
  } {
    const direct = this.moduleOverrides.get(def);
    if (direct !== undefined) {
      return { effective: direct, matchedKey: def };
    }
    const raw = (moduleClassDefinition(def) ?? (def as ModuleDefinition)) as Partial<DynamicModule>;
    if (raw && typeof raw === "object" && raw.module !== undefined) {
      const baseReplacement = this.moduleOverrides.get(raw.module);
      if (baseReplacement !== undefined) {
        return { effective: baseReplacement, matchedKey: raw.module };
      }
    }
    return { effective: def };
  }

  /** `builtins` 不对用户模块声明产生依赖，但会作为所有模块可见的内建 Provider 参与链接与快照。 */
  compile(root: ModuleInput, builtins: readonly ProviderLike[] = []): CompiledGraph {
    const compiledRoot = this.visit(root);
    for (const target of this.moduleOverrides.keys()) {
      if (!this.usedModuleOverrides.has(target)) {
        const def = readModuleDefinition(target);
        const label = moduleName(target, def);
        throw new ModuleDefinitionError(
          `Module override target "${label}" is not imported in this application.`,
        );
      }
    }
    // 在传播 Core 内建 Token 之前先传播受控全局模块导出，保证优先级：本地 > 显式导入 > 全局 > Core 内建。
    const globalExports = new Map<InjectionToken, CompiledProvider>();
    for (const mod of this.moduleOrder) {
      if (!mod.global) continue;
      for (const [token, provider] of mod.exported) {
        const existing = globalExports.get(token);
        if (existing && existing !== provider) {
          throw new ModuleDefinitionError(
            `Ambiguous global token "${getTokenName(token)}" (from ${existing.module.name} and ${mod.name}).`,
          );
        }
        globalExports.set(token, provider);
      }
    }
    if (globalExports.size > 0) {
      for (const target of this.moduleOrder) {
        for (const [token, provider] of globalExports) {
          if (target.local.has(token) || target.visible.has(token)) continue;
          target.visible.set(token, provider);
        }
      }
    }
    let core: CompiledModule | undefined;
    if (builtins.length || this.mocker !== undefined) {
      const createdCore = new CompiledModuleRecord("Core", undefined, false, []);
      for (const raw of builtins) {
        const provider = this.compileProvider(raw, createdCore, false);
        createdCore.local.set(provider.token, provider);
        createdCore.visible.set(provider.token, provider);
        createdCore.exported.set(provider.token, provider);
      }
      this.moduleOrder.push(createdCore);
      for (const target of this.moduleOrder) {
        if (target === createdCore) continue;
        for (const [token, provider] of createdCore.exported) {
          if (!target.visible.has(token)) target.visible.set(token, provider);
        }
      }
      core = createdCore;
    }
    const mocker = this.mocker;
    const mockedProviders = this.mockedProviders;
    const moduleOrder = this.moduleOrder;
    const coreModule = core;
    // 仅捕获编译结果与局部表，避免闭包持有 ModuleCompiler 实例阻止其余编译期表被 GC。
    const mockToken =
      mocker !== undefined && coreModule !== undefined
        ? (token: InjectionToken): CompiledProvider | undefined => {
            const existing = mockedProviders.get(token);
            if (existing !== undefined) return existing;
            const value = mocker(token);
            if (value === undefined) return undefined;
            const mocked = new CompiledProviderRecord(
              token,
              `Mocker.${getTokenName(token)}`,
              coreModule,
              [],
              "singleton",
              true,
              "value",
              { kind: "value", value },
            );
            mockedProviders.set(token, mocked);
            coreModule.local.set(token, mocked);
            coreModule.visible.set(token, mocked);
            coreModule.exported.set(token, mocked);
            for (const target of moduleOrder) {
              if (target !== coreModule && !target.visible.has(token)) {
                target.visible.set(token, mocked);
              }
            }
            return mocked;
          }
        : undefined;
    for (const token of this.overrides.keys()) {
      if (!this.usedOverrides.has(token)) {
        throw new ProviderRegistrationError(
          `Override token "${getTokenName(token)}" is not registered in this application.`,
        );
      }
    }

    // 第一遍：按 DAG 拓扑顺序链接全部依赖并检测循环依赖。
    const order: CompiledProvider[] = [];
    const done = new Set<CompiledProvider>(),
      active = new Set<CompiledProvider>();
    const stack: CompiledProvider[] = [];
    const link = (provider: CompiledProvider): void => {
      if (done.has(provider)) return;
      if (active.has(provider))
        throw new CircularDependencyError([...stack, provider].map(providerName));
      stack.push(provider);
      active.add(provider);
      for (const input of provider.inputs) {
        let dependency: CompiledProvider | undefined;
        const found = tryLookup(provider.module, input.token);
        if (found.found) {
          dependency = found.provider;
        } else if (found.privateOwner) {
          if (input.optional) {
            dependency = undefined;
          } else {
            const name = getTokenName(input.token);
            const path = [...stack.map(providerName), `${provider.module.name}.${name}`];
            throw new ProviderNotExportedError(
              name,
              provider.module.name,
              path,
              found.privateOwner.name,
            );
          }
        } else if (input.optional) {
          dependency = undefined;
        } else if (mockToken) {
          dependency = mockToken(input.token);
          if (dependency === undefined) {
            const name = getTokenName(input.token);
            const path = [...stack.map(providerName), `${provider.module.name}.${name}`];
            throw new ProviderNotFoundError(name, provider.module.name, path);
          }
        } else {
          const name = getTokenName(input.token);
          const path = [...stack.map(providerName), `${provider.module.name}.${name}`];
          throw new ProviderNotFoundError(name, provider.module.name, path);
        }
        provider.dependencies.push(dependency);
        if (!dependency) continue;
        if (active.has(dependency))
          throw new CircularDependencyError([...stack, dependency].map(providerName));
        link(dependency);
      }
      stack.pop();
      active.delete(provider);
      done.add(provider);
      order.push(provider);
    };
    for (const module of this.moduleOrder)
      for (const provider of module.local.values()) link(provider);

    // 第二遍：解析别名有效作用域，并检查 Singleton 是否直接或经由 Transient 间接依赖 Scoped（防止跨请求捕获泄漏）。
    const scopes = new Map<CompiledProvider, ProviderScope>();
    const effectiveScope = (provider: CompiledProvider): ProviderScope => {
      const known = scopes.get(provider);
      if (known !== undefined) return known;
      const scope =
        provider.recipe.kind === "alias"
          ? effectiveScope(provider.dependencies[0]!)
          : provider.scope;
      scopes.set(provider, scope);
      return scope;
    };
    // 记录每个 Provider 到首个 Scoped 依赖的最短路径；null 表示不触达任何 Scoped 依赖。
    const scopedPaths = new Map<CompiledProvider, readonly string[] | null>();
    const scopedPathOf = (provider: CompiledProvider): readonly string[] | null => {
      const cached = scopedPaths.get(provider);
      if (cached !== undefined) return cached;
      const scope = effectiveScope(provider);
      if (scope === "scoped") {
        const selfPath = [provider.name];
        scopedPaths.set(provider, selfPath);
        return selfPath;
      }
      if (scope === "transient") {
        for (const dependency of provider.dependencies) {
          if (!dependency) continue;
          const tail = scopedPathOf(dependency);
          if (tail) {
            const full = [provider.name, ...tail];
            scopedPaths.set(provider, full);
            return full;
          }
        }
      }
      scopedPaths.set(provider, null);
      return null;
    };
    for (const provider of order) {
      provider.scope = effectiveScope(provider);
      if (provider.scope !== "singleton") continue;
      for (const dependency of provider.dependencies) {
        if (!dependency) continue;
        const tail = scopedPathOf(dependency);
        if (!tail) continue;
        const targetName = tail[tail.length - 1]!;
        throw new ScopeViolationError(
          `Singleton provider "${provider.name}" cannot depend on scoped provider "${targetName}". Inject a scope-aware resolver or move the dependent provider to scoped scope.`,
          [provider.name, ...tail],
        );
      }
    }
    return {
      root: compiledRoot,
      modules: [...this.moduleOrder],
      order,
      definitions: this.modules,
      mock: mockToken,
    };
  }

  /** 将单个 Provider 定义（含 override 替换）编译为执行描述，并完成元数据读取与 lazy 启动钩子校验。 */
  private compileProvider(
    raw: ProviderLike,
    module: CompiledModule,
    useOverrides = true,
  ): CompiledProvider {
    const declared: unknown =
      typeof raw === "function" ? raw : (raw as Provider | undefined)?.provide;
    const override = useOverrides ? this.overrides.get(declared as InjectionToken) : undefined;
    if (override) this.usedOverrides.add(declared as InjectionToken);
    const selected = override ?? raw;
    const p = (
      typeof selected === "function"
        ? { provide: selected, useClass: selected as Constructor }
        : selected
    ) as Provider;
    validateProvider(p, module.name);
    if (module.local.has(p.provide))
      throw new ProviderRegistrationError(
        `Duplicate token "${getTokenName(p.provide)}" in module "${module.name}".`,
      );
    let inputs: readonly CompiledInput[] = [],
      eager = true,
      recipe: Recipe;
    const scope: ProviderScope = "scope" in p && p.scope !== undefined ? p.scope : "singleton";
    if ("useClass" in p) {
      const ctor = p.useClass;
      if (p.inject !== undefined) {
        inputs = p.inject.map(toCompiledInput);
      } else {
        const deps = this.metadata.get(ctor) ?? readClassDependencies(ctor, module.name);
        this.metadata.set(ctor, deps);
        inputs = deps.map(toCompiledInput);
      }
      eager = p.eager ?? true;
      if (!eager || scope !== "singleton") {
        const prototype = ctor.prototype as Record<string, unknown> | undefined;
        for (const hook of STARTUP_HOOKS) {
          if (prototype && typeof prototype[hook] === "function") {
            throw new ProviderRegistrationError(
              scope !== "singleton"
                ? `${scope === "scoped" ? "Scoped" : "Transient"} provider "${getTokenName(p.provide)}" implements ${hook}; startup hooks are only supported on eager singleton providers.`
                : `Lazy provider "${getTokenName(p.provide)}" implements ${hook}; mark it eager or remove the startup hook.`,
            );
          }
        }
      }
      recipe = { kind: "create", from: "class", ctor: ctor as RuntimeConstructor };
    } else if ("useFactory" in p) {
      const factory = p.useFactory;
      inputs = (p.inject ?? []).map(toCompiledInput);
      eager = p.eager ?? true;
      recipe = { kind: "create", from: "factory", make: (args) => factory(...args) };
    } else if ("useAlias" in p) {
      inputs = [{ token: p.useAlias, optional: false }];
      recipe = { kind: "alias" };
    } else {
      recipe = { kind: "value", value: p.useValue };
    }
    const strategy: ProviderStrategy =
      recipe.kind === "value" ? "value" : recipe.kind === "alias" ? "alias" : scope;
    const name = `${module.name}.${getTokenName(p.provide)}`;
    return new CompiledProviderRecord(
      p.provide,
      name,
      module,
      inputs,
      scope,
      eager,
      strategy,
      recipe,
    );
  }

  private registerProviders(
    targetModule: CompiledModuleRecord,
    list: readonly ProviderLike[] | undefined,
  ): void {
    if (!list) return;
    for (const raw of list) {
      const provider = this.compileProvider(raw, targetModule);
      targetModule.local.set(provider.token, provider);
      targetModule.visible.set(provider.token, provider);
    }
  }

  /** 递归访问模块图：校验定义、检测模块循环、合并动态模块字段并建立本地/可见/导出索引。 */
  private visit(originalDef: ModuleInput): CompiledModule {
    const { effective: def, matchedKey } = this.resolveModuleOverride(originalDef);
    if (matchedKey !== undefined) this.usedModuleOverrides.add(matchedKey);
    const classDefinition = moduleClassDefinition(def);
    const definition = classDefinition ?? (def as ModuleDefinition);
    if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
      throw new ModuleDefinitionError(
        "Expected a module definition or a class decorated with @Module.",
      );
    }
    if (this.importing.has(def)) {
      const labelOf = (input: ModuleInput): string => {
        const clsDef = moduleClassDefinition(input);
        const rawDef = clsDef ?? (input as ModuleDefinition);
        const own = moduleName(input, rawDef);
        if (own !== "<anonymous>") return own;
        const baseRef = (rawDef as Partial<DynamicModule>).module;
        if (baseRef !== undefined) {
          const baseCls = moduleClassDefinition(baseRef);
          return moduleName(baseRef, baseCls ?? (baseRef as ModuleDefinition));
        }
        return own;
      };
      throw new ModuleCircularDependencyError([...this.importing, def].map(labelOf));
    }
    const previous = this.modules.get(def);
    if (previous) {
      if (originalDef !== def) this.modules.set(originalDef, previous);
      return previous;
    }

    const dynamic = (definition as Partial<DynamicModule>).module;
    let base: ModuleInput | undefined;
    let baseDefinition: ModuleDefinition | undefined;
    if (dynamic !== undefined) {
      const baseClass = moduleClassDefinition(dynamic);
      const baseObject = typeof dynamic === "object" && dynamic !== null && !Array.isArray(dynamic);
      if (!baseClass && !baseObject) {
        throw new ModuleDefinitionError(
          `Dynamic module "${moduleName(def, definition)}" must reference a module definition or an @Module class.`,
        );
      }
      const rootToken = (definition as DynamicModule).rootToken;
      if (rootToken !== undefined) {
        if (!isToken(rootToken))
          throw new ModuleDefinitionError("Dynamic module rootToken must be an injection token.");
        if (this.rootTokens.has(rootToken)) {
          throw new ModuleDefinitionError(
            `Duplicate forRoot registration for ${getTokenName(rootToken)}. Import the same configured module object instead.`,
          );
        }
        this.rootTokens.add(rootToken);
      }
      base = dynamic;
      baseDefinition = baseClass ?? (dynamic as ModuleDefinition);
      if ((baseDefinition as Partial<DynamicModule>).module !== undefined) {
        throw new ModuleDefinitionError(
          `Dynamic module "${moduleName(def, definition)}" must reference a module definition or an @Module class.`,
        );
      }
    }
    const name =
      moduleName(def, definition) === "<anonymous>"
        ? moduleName(base, baseDefinition)
        : moduleName(def, definition);
    if (definition.name !== undefined && typeof definition.name !== "string")
      throw new ModuleDefinitionError("Module name must be a string.");
    if (baseDefinition?.name !== undefined && typeof baseDefinition.name !== "string")
      throw new ModuleDefinitionError("Dynamic module base name must be a string.");
    if (definition.global !== undefined && typeof definition.global !== "boolean")
      throw new ModuleDefinitionError(`Module "${name}" global option must be a boolean.`);
    if (baseDefinition?.global !== undefined && typeof baseDefinition.global !== "boolean")
      throw new ModuleDefinitionError(`Dynamic module "${name}" global option must be a boolean.`);
    const isGlobal =
      definition.global ??
      baseDefinition?.global ??
      (isGlobalClass(def) || (base !== undefined && isGlobalClass(base)));
    for (const field of ["imports", "providers", "exports"] as const) {
      if (definition[field] !== undefined && !Array.isArray(definition[field]))
        throw new ModuleDefinitionError(`Expected ${field} array in module "${name}".`);
      if (baseDefinition?.[field] !== undefined && !Array.isArray(baseDefinition[field]))
        throw new ModuleDefinitionError(`Expected ${field} array in dynamic module "${name}".`);
    }

    this.importing.add(def);
    let module: CompiledModule;
    try {
      const imports: CompiledModule[] = [];
      if (baseDefinition?.imports)
        for (const item of baseDefinition.imports) imports.push(this.visit(item));
      if (definition.imports) for (const item of definition.imports) imports.push(this.visit(item));

      const createdModule = new CompiledModuleRecord(name, def, Boolean(isGlobal), imports);
      module = createdModule;
      this.registerProviders(createdModule, baseDefinition?.providers);
      this.registerProviders(createdModule, definition.providers);

      for (const imported of imports) {
        for (const [token, provider] of imported.exported) {
          if (createdModule.local.has(token)) continue;
          const visible = createdModule.visible.get(token);
          if (visible && visible !== provider)
            throw new ModuleDefinitionError(
              `Ambiguous imported token "${getTokenName(token)}" in module "${createdModule.name}" (from ${visible.module.name} and ${imported.name}).`,
            );
          createdModule.visible.set(token, provider);
        }
      }

      // 导出分两类收集：显式 Token 导出优先级始终高于整模块再导出，消除 exports 数组顺序歧义。
      const explicitExports: InjectionToken[] = [];
      const reexportedModules: CompiledModule[] = [];
      const collectExports = (list: readonly ModuleExport[] | undefined): void => {
        if (!list) return;
        for (const entry of list) {
          const isModuleClass = moduleClassDefinition(entry) !== undefined;
          if (!isModuleClass && isToken(entry)) {
            explicitExports.push(entry);
            continue;
          }
          if (isModuleClass || (entry && typeof entry === "object" && !Array.isArray(entry))) {
            const target = imports.find(
              (imported) =>
                imported.definition === entry ||
                this.modules.get(entry as ModuleInput) === imported,
            );
            if (!target)
              throw new ModuleDefinitionError(
                `Module "${name}" can only re-export a module it imports: ${(entry as { name?: string }).name ?? "<anonymous>"}.`,
              );
            reexportedModules.push(target);
            continue;
          }
          throw new ModuleDefinitionError(
            `Module "${name}" can only export tokens or imported modules.`,
          );
        }
      };
      collectExports(baseDefinition?.exports);
      collectExports(definition.exports);

      // 先登记显式 Token 导出，以便在整模块再导出冲突时判断该 Token 是否已被本模块显式消歧。
      const explicitSet = new Set<InjectionToken>();
      for (const token of explicitExports) {
        const provider = createdModule.local.get(token) ?? createdModule.visible.get(token);
        if (!provider)
          throw new ModuleDefinitionError(
            `Module "${createdModule.name}" can only export tokens registered locally or by an imported module: ${getTokenName(token)}.`,
          );
        createdModule.exported.set(token, provider);
        explicitSet.add(token);
      }
      for (const target of reexportedModules) {
        for (const [token, provider] of target.exported) {
          if (explicitSet.has(token)) continue;
          const existing = createdModule.exported.get(token);
          if (existing && existing !== provider) {
            throw new ModuleDefinitionError(
              `Ambiguous re-exported token "${getTokenName(token)}" in module "${createdModule.name}" (from ${existing.module.name} and ${target.name}); export the token explicitly to disambiguate.`,
            );
          }
          createdModule.exported.set(token, provider);
        }
      }
    } finally {
      this.importing.delete(def);
    }
    this.modules.set(def, module);
    if (originalDef !== def) this.modules.set(originalDef, module);
    this.moduleOrder.push(module);
    return module;
  }
}
