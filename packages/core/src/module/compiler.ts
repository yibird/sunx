// @sunxjs/transform-ignore
import type {
  Constructor,
  DynamicModule,
  InjectionToken,
  ModuleDefinition,
  ModuleExport,
  ModuleInput,
  ModuleOverride,
  Provider,
  ProviderDependency,
  ProviderLike,
  ProviderMocker,
  ProviderScope,
} from "../contracts.ts";
import {
  CircularDependencyError,
  ModuleCircularDependencyError,
  ModuleDefinitionError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderRegistrationError,
  ScopeViolationError,
} from "../error.ts";
import { readClassDependencies } from "../metadata.ts";
import { getTokenName, isToken } from "../token.ts";
import { isGlobalClass, moduleClassDefinition, readModuleDefinition } from "./definition.ts";
import {
  type Recipe,
  type RuntimeConstructor,
  type ProviderStrategy,
  type CompiledInput,
  type CompiledProvider,
  type CompiledModule,
  CompiledProviderRecord,
  CompiledModuleRecord,
  type CompiledGraph,
} from "./graph.ts";
import { providerName, providerNotFoundHint, tryLookup } from "./lookup.ts";
import { toCompiledInput, validateProvider } from "./provider.ts";
import { isArray, isBoolean, isFunc, isObject, isString } from "../internal/is.ts";

/** 模块的可读名称：显式 name 优先，`@Module` 类使用类名。 */
function moduleName(
  identity: ModuleInput | undefined,
  definition: ModuleDefinition | undefined,
): string {
  if (definition?.name !== undefined) return definition.name;
  if (isFunc(identity)) return (identity as { name?: string }).name || "<anonymous>";
  return "<anonymous>";
}
const STARTUP_HOOKS = ["onModuleInit", "onApplicationBootstrap", "onApplicationReady"] as const;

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
      const token = isFunc(raw) ? raw : (raw as Provider | undefined)?.provide;
      if (!isToken(token))
        throw new ProviderRegistrationError(
          "Invalid override provider: expected a class, string or symbol token.",
        );
      if (this.overrides.has(token))
        throw new ProviderRegistrationError(`Duplicate override token "${getTokenName(token)}".`);
      this.overrides.set(token, raw);
    }
    if (options.moduleOverrides !== undefined) {
      if (!isArray(options.moduleOverrides)) {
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
    if (options.mocker !== undefined && !isFunc(options.mocker)) {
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
            const hint = providerNotFoundHint(this.moduleOrder, provider.module, input.token, name);
            throw new ProviderNotFoundError(name, provider.module.name, path, hint);
          }
        } else {
          const name = getTokenName(input.token);
          const path = [...stack.map(providerName), `${provider.module.name}.${name}`];
          const hint = providerNotFoundHint(this.moduleOrder, provider.module, input.token, name);
          throw new ProviderNotFoundError(name, provider.module.name, path, hint);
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
    const declared: unknown = isFunc(raw) ? raw : (raw as Provider | undefined)?.provide;
    const override = useOverrides ? this.overrides.get(declared as InjectionToken) : undefined;
    if (override) this.usedOverrides.add(declared as InjectionToken);
    const selected = override ?? raw;
    const p = (
      isFunc(selected) ? { provide: selected, useClass: selected as Constructor } : selected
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
          if (prototype && isFunc(prototype[hook])) {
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
    if (!definition || typeof definition !== "object" || isArray(definition)) {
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
      const baseObject = isObject(dynamic) && !isArray(dynamic);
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
    if (definition.name !== undefined && !isString(definition.name))
      throw new ModuleDefinitionError("Module name must be a string.");
    if (baseDefinition?.name !== undefined && !isString(baseDefinition.name))
      throw new ModuleDefinitionError("Dynamic module base name must be a string.");
    if (definition.global !== undefined && !isBoolean(definition.global))
      throw new ModuleDefinitionError(`Module "${name}" global option must be a boolean.`);
    if (baseDefinition?.global !== undefined && !isBoolean(baseDefinition.global))
      throw new ModuleDefinitionError(`Dynamic module "${name}" global option must be a boolean.`);
    const isGlobal =
      definition.global ??
      baseDefinition?.global ??
      (isGlobalClass(def) || (base !== undefined && isGlobalClass(base)));
    for (const field of ["imports", "providers", "exports"] as const) {
      if (definition[field] !== undefined && !isArray(definition[field]))
        throw new ModuleDefinitionError(`Expected ${field} array in module "${name}".`);
      if (baseDefinition?.[field] !== undefined && !isArray(baseDefinition[field]))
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
          if (isModuleClass || (entry && typeof entry === "object" && !isArray(entry))) {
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
