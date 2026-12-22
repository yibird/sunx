// @sunxjs/transform-ignore
import { ProviderResolver } from "./resolver.ts";
import type { InjectionToken, ModuleInput } from "../../contracts.ts";
import type { DependencyGraphSnapshot, DiagnosticSink } from "../../diagnostics.ts";
import {
  ApplicationStateError,
  ModuleDefinitionError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderNotReadyError,
  ScopeViolationError,
} from "../../error.ts";
import { tryLookup } from "../../module/lookup.ts";
import type { ClassProviderDescriptor, ModuleRef } from "../../module/registry.ts";
import type { CompiledGraph, CompiledModule, CompiledProvider } from "../../module/graph.ts";
import type { ScopeContext, ScopeKind } from "../../scope.ts";
import { getTokenName } from "../../token.ts";
import { buildDependencyGraphSnapshot } from "./diagnostics.ts";
import { disposeOwnedInstance, invokeLifecycleHook } from "./lifecycle.ts";
import {
  CREATING,
  isObject,
  READY,
  RESOLVED_VOID,
  resolveStrategy,
  type HookTarget,
  type InstanceBucket,
  type InstanceEntry,
  type OwnedInstance,
  type RuntimeScope,
} from "./slots.ts";

/**
 * 解析引擎。Singleton 缓存在 Application 内并支持并发去重；Scoped 缓存在各自的
 * ScopeContext 内；Transient 每次创建。`get()` 是只读同步快路径，`resolve()` 支持
 * 异步工厂和首次创建；生命周期钩子只作用于容器创建的 Singleton 实例。
 */
export class Injector {
  private readonly providers: ProviderResolver;

  private readonly appBucket: InstanceBucket = {
    entries: new Map(),
    owned: [],
    pending: undefined,
  };
  private readonly initHooks: HookTarget[] = [];
  private readonly bootstrapHooks: HookTarget[] = [];
  private readonly readyHooks: HookTarget[] = [];
  private readonly shutdownHooks: HookTarget[] = [];
  private readonly destroyHooks: HookTarget[] = [];
  /** 根模块 Token 级热缓存：允许缓存 CREATING 槽，让后续同步 `get()` 直接返回 NotReady 而非重复查找。 */
  private readonly rootEntries = new Map<InjectionToken, InstanceEntry>();
  private readonly rootLookups = new Map<InjectionToken, CompiledProvider>();
  private readonly moduleLookups = new Map<CompiledModule, Map<InjectionToken, CompiledProvider>>();
  private readonly moduleRefs = new Map<
    CompiledModule,
    { readonly ref: ModuleRef; readonly tokenEntries: Map<InjectionToken, InstanceEntry> }
  >();
  private readonly scopes = new Set<RuntimeScope>();
  private readonly disposed = new WeakSet<object>();
  private cachedClassProviders: readonly ClassProviderDescriptor[] | undefined;
  private closed = false;
  private shutdownDone = false;
  private destroyDone = false;
  private nextScopeId = 0;

  constructor(
    private readonly graph: CompiledGraph,
    private readonly diagnostics?: DiagnosticSink,
  ) {
    this.providers = new ProviderResolver({
      appBucket: this.appBucket,
      initHooks: this.initHooks,
      bootstrapHooks: this.bootstrapHooks,
      readyHooks: this.readyHooks,
      shutdownHooks: this.shutdownHooks,
      destroyHooks: this.destroyHooks,
      rootEntries: this.rootEntries,
      graph: this.graph,
      diagnostics: this.diagnostics,
    });
  }

  /** 标记容器已关闭并释放全部内部缓存与引用。 */
  markClosed(): void {
    this.closed = true;
    this.clearState();
  }

  /** 同步读取已落定的 Value/Singleton；异步创建、Scoped、Transient 会抛出明确错误。 */
  get<T>(token: InjectionToken<T>): T {
    if (this.closed)
      throw new ApplicationStateError("Cannot resolve providers after the container is closed.");
    const cached = this.rootEntries.get(token);
    if (cached !== undefined) {
      if (cached.state === READY) return cached.value as T;
      throw new ProviderNotReadyError(
        getTokenName(token),
        "an asynchronous creation is in progress",
      );
    }
    return this.getSlow(token) as T;
  }

  private getSlow(token: InjectionToken): unknown {
    const provider = this.lookupRoot(token);
    this.assertAppSync(provider);
    try {
      const value = this.providers.loadSync(provider, undefined);
      const entry = this.providers.stableEntry(provider);
      if (entry) this.rootEntries.set(token, entry);
      return value;
    } catch (error) {
      const entry = this.providers.stableEntry(provider);
      if (entry) this.rootEntries.set(token, entry);
      throw error;
    }
  }

  /** 异步解析根模块可见的 Provider；缓存命中时直接复用已缓存的 Promise。 */
  resolve<T>(token: InjectionToken<T>): Promise<T> {
    if (this.closed)
      return Promise.reject(
        new ApplicationStateError("Cannot resolve providers after the container is closed."),
      );
    const cached = this.rootEntries.get(token);
    if (cached !== undefined) {
      return (cached.promise ?? (cached.promise = Promise.resolve(cached.value))) as Promise<T>;
    }
    let provider: CompiledProvider;
    try {
      provider = this.lookupRoot(token);
    } catch (error) {
      return Promise.reject(error);
    }
    const promise = this.resolveWithoutScope<T>(provider);
    const entry = this.providers.stableEntry(provider);
    if (entry) this.rootEntries.set(token, entry);
    return promise;
  }

  createScope(kind: ScopeKind): ScopeContext {
    return this.createScopeFor(this.graph.root, kind);
  }

  /** 根作用域按根可见性解析；惰性分配 scoped/transient 表与注册集合，纯单例请求零额外堆分配。 */
  private createScopeFor(module: CompiledModule, kind: ScopeKind): ScopeContext {
    if (this.closed)
      throw new ApplicationStateError("Cannot create a scope after the container is closed.");
    const id = ++this.nextScopeId;
    const isRoot = module === this.graph.root;
    let runtime: RuntimeScope | undefined;
    let tokenEntries: Map<InjectionToken, InstanceEntry> | undefined;
    let closing: Promise<void> | undefined;
    let closedScope = false;
    const ensureRuntime = (): RuntimeScope => {
      if (runtime !== undefined) return runtime;
      const entries = new Map<CompiledProvider, InstanceEntry>();
      const owned: OwnedInstance[] = [];
      runtime = { id, kind, entries, owned, pending: undefined, dispose };
      this.scopes.add(runtime);
      return runtime;
    };
    const dispose = (): Promise<void> => {
      if (closing) return closing;
      closedScope = true;
      const active = runtime;
      if (active === undefined) {
        tokenEntries = undefined;
        closing = RESOLVED_VOID;
        return RESOLVED_VOID;
      }
      closing = (async () => {
        while (active.pending && active.pending.size) {
          await Promise.allSettled([...active.pending]);
        }
        const errors: unknown[] = [];
        for (let index = active.owned.length - 1; index >= 0; index--) {
          const { instance, provider } = active.owned[index]!;
          await disposeOwnedInstance(instance, provider, this.disposed, this.diagnostics, errors);
        }
        active.owned.length = 0;
        active.entries.clear();
        tokenEntries?.clear();
        tokenEntries = undefined;
        active.pending = undefined;
        this.scopes.delete(active);
        if (errors.length) throw new AggregateError(errors, `Errors while disposing scope ${id}.`);
      })();
      return closing;
    };
    return {
      id,
      kind,
      resolve: <T>(token: InjectionToken<T>): Promise<T> => {
        if (closedScope)
          return Promise.reject(new ScopeViolationError(`Scope ${id} has been disposed.`));
        if (this.closed)
          return Promise.reject(
            new ApplicationStateError("Cannot resolve providers after the container is closed."),
          );
        if (isRoot) {
          const rootCached = this.rootEntries.get(token);
          if (rootCached !== undefined) return this.providers.promiseFor(rootCached) as Promise<T>;
        }
        if (tokenEntries !== undefined) {
          const cached = tokenEntries.get(token);
          if (cached !== undefined) return this.providers.promiseFor(cached) as Promise<T>;
        }
        let provider: CompiledProvider;
        try {
          provider = isRoot ? this.lookupRoot(token) : this.lookupInModule(module, token);
        } catch (error) {
          return Promise.reject(error);
        }
        const effective = resolveStrategy(provider);
        if (effective === "value" || effective === "singleton") {
          const promise = this.providers.load(provider, undefined) as Promise<T>;
          if (isRoot) {
            const entry = this.providers.stableEntry(provider);
            if (entry?.state === READY) this.rootEntries.set(token, entry);
          }
          return promise;
        }
        const active = ensureRuntime();
        const promise = this.providers.load(provider, active) as Promise<T>;
        if (effective === "scoped") {
          const entry = this.providers.stableEntry(provider, active);
          if (entry?.state === READY) {
            (tokenEntries ??= new Map()).set(token, entry);
          }
        }
        return promise;
      },
      dispose,
      [Symbol.asyncDispose]: dispose,
    };
  }

  async initSingletons(): Promise<void> {
    for (const provider of this.graph.order) {
      if (!(provider.scope === "singleton" && provider.recipe.kind === "create" && provider.eager))
        continue;
      const existing = this.appBucket.entries.get(provider);
      if (existing) {
        if (existing.state === CREATING && existing.promise) await existing.promise;
        continue;
      }
      const eager = this.providers.createEager(provider);
      if (eager === false) await this.providers.load(provider, undefined);
      else if (eager !== true) await eager;
    }
  }

  module(definition: ModuleInput): ModuleRef {
    if (this.closed)
      throw new ApplicationStateError(
        "Cannot create a module reference after the container is closed.",
      );
    const compiled = this.graph.definitions.get(definition);
    if (!compiled) {
      const name = (definition as { name?: string } | undefined)?.name ?? "<anonymous>";
      throw new ModuleDefinitionError(`Module "${name}" is not part of this application.`);
    }
    const existing = this.moduleRefs.get(compiled);
    if (existing) return existing.ref;

    const tokenEntries = new Map<InjectionToken, InstanceEntry>();
    const ref: ModuleRef = {
      name: compiled.name,
      createScope: (kind: ScopeKind = "request"): ScopeContext =>
        this.createScopeFor(compiled, kind),
      get: <T>(token: InjectionToken<T>): T => {
        if (this.closed)
          throw new ApplicationStateError(
            "Cannot resolve providers after the container is closed.",
          );
        const cached = tokenEntries.get(token);
        if (cached !== undefined) return cached.value as T;
        const provider = this.lookupInModule(compiled, token);
        this.assertAppSync(provider);
        const value = this.providers.loadSync(provider, undefined) as T;
        const entry = this.providers.stableEntry(provider);
        if (entry?.state === READY) tokenEntries.set(token, entry);
        return value;
      },
      resolve: <T>(token: InjectionToken<T>): Promise<T> => {
        if (this.closed)
          return Promise.reject(
            new ApplicationStateError("Cannot resolve providers after the container is closed."),
          );
        const cached = tokenEntries.get(token);
        if (cached !== undefined) return this.providers.promiseFor(cached) as Promise<T>;
        let provider: CompiledProvider;
        try {
          provider = this.lookupInModule(compiled, token);
        } catch (error) {
          return Promise.reject(error);
        }
        const promise = this.resolveWithoutScope<T>(provider);
        const entry = this.providers.stableEntry(provider);
        if (entry?.state === READY) tokenEntries.set(token, entry);
        return promise;
      },
    };
    this.moduleRefs.set(compiled, { ref, tokenEntries });
    return ref;
  }

  classProviders(): readonly ClassProviderDescriptor[] {
    if (this.closed)
      throw new ApplicationStateError(
        "Cannot inspect class providers after the container is closed.",
      );
    if (this.cachedClassProviders !== undefined) return this.cachedClassProviders;
    const descriptors: ClassProviderDescriptor[] = [];
    for (const module of this.graph.modules) {
      if (!module.definition) continue;
      for (const provider of module.local.values()) {
        const recipe = provider.recipe;
        if (recipe.kind !== "create" || recipe.from !== "class") continue;
        descriptors.push(
          Object.freeze({ module: module.definition, token: provider.token, ctor: recipe.ctor }),
        );
      }
    }
    this.cachedClassProviders = Object.freeze(descriptors);
    return this.cachedClassProviders;
  }

  settledSingletons(): readonly unknown[] {
    if (this.closed)
      throw new ApplicationStateError(
        "Cannot inspect settled singletons after the container is closed.",
      );
    const seen = new Set<object>();
    for (const entry of this.appBucket.entries.values()) {
      if (entry.state === READY && isObject(entry.value)) seen.add(entry.value);
    }
    return Object.freeze([...seen]);
  }

  async moduleInit(): Promise<void> {
    for (const target of this.initHooks) {
      await invokeLifecycleHook("onModuleInit", target.instance, target.name, this.diagnostics);
    }
  }

  async bootstrap(): Promise<void> {
    for (const target of this.bootstrapHooks) {
      await invokeLifecycleHook(
        "onApplicationBootstrap",
        target.instance,
        target.name,
        this.diagnostics,
      );
    }
  }

  async ready(): Promise<void> {
    for (const target of this.readyHooks) {
      await invokeLifecycleHook(
        "onApplicationReady",
        target.instance,
        target.name,
        this.diagnostics,
      );
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownDone || this.destroyDone) return;
    this.shutdownDone = true;
    const errors: unknown[] = [];
    for (const target of [...this.shutdownHooks].reverse()) {
      try {
        await invokeLifecycleHook(
          "onApplicationShutdown",
          target.instance,
          target.name,
          this.diagnostics,
        );
      } catch (cause) {
        errors.push(cause);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Errors while shutting down application.");
  }

  async destroy(): Promise<void> {
    if (this.destroyDone) return;
    this.destroyDone = true;
    this.closed = true;
    while (this.appBucket.pending && this.appBucket.pending.size) {
      await Promise.allSettled([...this.appBucket.pending]);
    }
    const errors: unknown[] = [];
    for (const target of [...this.destroyHooks].reverse()) {
      try {
        await invokeLifecycleHook(
          "onModuleDestroy",
          target.instance,
          target.name,
          this.diagnostics,
        );
      } catch (cause) {
        errors.push(cause);
      }
    }
    for (let index = this.appBucket.owned.length - 1; index >= 0; index--) {
      const { instance, provider } = this.appBucket.owned[index]!;
      await disposeOwnedInstance(instance, provider, this.disposed, this.diagnostics, errors);
    }
    this.clearState();
    if (errors.length)
      throw new AggregateError(errors, "Errors while destroying application resources.");
  }

  get hasOpenScopes(): boolean {
    return this.scopes.size > 0;
  }

  async closeScopes(): Promise<void> {
    const errors: unknown[] = [];
    for (const scope of [...this.scopes].reverse()) {
      try {
        await scope.dispose();
      } catch (cause) {
        errors.push(cause);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Errors while disposing scopes.");
  }

  snapshot(): DependencyGraphSnapshot {
    return buildDependencyGraphSnapshot(this.graph, this.providers.dynamicEdges);
  }

  private clearState(): void {
    this.appBucket.owned.length = 0;
    this.appBucket.entries.clear();
    this.appBucket.pending = undefined;
    this.scopes.clear();
    this.initHooks.length = 0;
    this.bootstrapHooks.length = 0;
    this.readyHooks.length = 0;
    this.shutdownHooks.length = 0;
    this.destroyHooks.length = 0;
    this.rootEntries.clear();
    this.rootLookups.clear();
    this.moduleLookups.clear();
    for (const cached of this.moduleRefs.values()) cached.tokenEntries.clear();
    this.moduleRefs.clear();
    this.providers.clear();
    this.cachedClassProviders = undefined;
  }

  private resolveWithoutScope<T>(provider: CompiledProvider): Promise<T> {
    if (provider.scope === "transient") {
      return Promise.reject(
        new ScopeViolationError(
          `Transient provider "${provider.name}" needs an owning ScopeContext. Use createScope().resolve() and dispose the scope.`,
          [provider.name],
        ),
      );
    }
    return this.providers.load(provider, undefined) as Promise<T>;
  }

  private assertAppSync(provider: CompiledProvider): void {
    if (provider.scope === "scoped") {
      throw new ScopeViolationError(
        `Scoped provider "${provider.name}" cannot be read by app.get(); use a ScopeContext.`,
      );
    }
    if (provider.scope === "transient") {
      throw new ProviderNotReadyError(provider.name, "Transient providers require resolve()");
    }
  }

  private lookupRoot(token: InjectionToken): CompiledProvider {
    let provider = this.rootLookups.get(token);
    if (!provider) {
      provider = this.lookupInTable(this.graph.root, token, this.rootLookups);
    }
    return provider;
  }

  private lookupInModule(module: CompiledModule, token: InjectionToken): CompiledProvider {
    let table = this.moduleLookups.get(module);
    if (!table) {
      table = new Map();
      this.moduleLookups.set(module, table);
    }
    let provider = table.get(token);
    if (!provider) {
      provider = this.lookupInTable(module, token, table);
    }
    return provider;
  }

  private lookupInTable(
    module: CompiledModule,
    token: InjectionToken,
    table: Map<InjectionToken, CompiledProvider>,
  ): CompiledProvider {
    const result = tryLookup(module, token);
    if (result.found) {
      table.set(token, result.provider);
      return result.provider;
    }
    if (result.privateOwner) {
      const name = getTokenName(token);
      throw new ProviderNotExportedError(
        name,
        module.name,
        [`${module.name}.${name}`],
        result.privateOwner.name,
      );
    }
    if (this.graph.mock) {
      const mocked = this.graph.mock(token);
      if (mocked !== undefined) {
        table.set(token, mocked);
        return mocked;
      }
    }
    const name = getTokenName(token);
    throw new ProviderNotFoundError(name, module.name, [`${module.name}.${name}`]);
  }
}
