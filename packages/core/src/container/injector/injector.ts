// @sunxjs/transform-ignore
import { isPromiseLike } from "../../internal/promise.ts";
import type { InjectionToken, ModuleInput } from "../../contracts.ts";
import {
  reportDiagnostic,
  type DependencyGraphSnapshot,
  type DiagnosticSink,
} from "../../diagnostics.ts";
import {
  ApplicationStateError,
  CircularDependencyError,
  ModuleDefinitionError,
  ProviderCreationError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderNotReadyError,
  ScopeViolationError,
} from "../../error.ts";
import {
  providerName,
  tryLookup,
  type ClassProviderDescriptor,
  type CompiledGraph,
  type CompiledModule,
  type CompiledProvider,
  type ModuleRef,
} from "../../module.ts";
import type { ScopeContext, ScopeKind } from "../../scope.ts";
import { getTokenName } from "../../token.ts";
import { enterInjection, leaveInjection } from "../inject.ts";
import { buildDependencyGraphSnapshot } from "./diagnostics.ts";
import { disposeOwnedInstance, invokeLifecycleHook } from "./lifecycle.ts";
import {
  addPending,
  CREATING,
  creatingEntry,
  deletePending,
  EMPTY_ARGS,
  findDisposer,
  isObject,
  NOT_READY,
  READY,
  readyEntry,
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
  /** 当前同步构造调用栈，用于检测 `inject()` 与同步创建链上的循环依赖。 */
  private readonly syncBuilding: CompiledProvider[] = [];
  private dynamicEdges: Array<{ readonly from: string; readonly to: string }> | undefined;
  private dynamicEdgeKeys: Set<string> | undefined;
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
  ) {}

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
      const value = this.loadSync(provider, undefined);
      const entry = this.stableEntry(provider);
      if (entry) this.rootEntries.set(token, entry);
      return value;
    } catch (error) {
      const entry = this.stableEntry(provider);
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
    const entry = this.stableEntry(provider);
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
          if (rootCached !== undefined) return this.promiseFor(rootCached) as Promise<T>;
        }
        if (tokenEntries !== undefined) {
          const cached = tokenEntries.get(token);
          if (cached !== undefined) return this.promiseFor(cached) as Promise<T>;
        }
        let provider: CompiledProvider;
        try {
          provider = isRoot ? this.lookupRoot(token) : this.lookupInModule(module, token);
        } catch (error) {
          return Promise.reject(error);
        }
        const effective = resolveStrategy(provider);
        if (effective === "value" || effective === "singleton") {
          const promise = this.load(provider, undefined) as Promise<T>;
          if (isRoot) {
            const entry = this.stableEntry(provider);
            if (entry?.state === READY) this.rootEntries.set(token, entry);
          }
          return promise;
        }
        const active = ensureRuntime();
        const promise = this.load(provider, active) as Promise<T>;
        if (effective === "scoped") {
          const entry = this.stableEntry(provider, active);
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
      const eager = this.createEager(provider);
      if (eager === false) await this.load(provider, undefined);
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
        const value = this.loadSync(provider, undefined) as T;
        const entry = this.stableEntry(provider);
        if (entry?.state === READY) tokenEntries.set(token, entry);
        return value;
      },
      resolve: <T>(token: InjectionToken<T>): Promise<T> => {
        if (this.closed)
          return Promise.reject(
            new ApplicationStateError("Cannot resolve providers after the container is closed."),
          );
        const cached = tokenEntries.get(token);
        if (cached !== undefined) return this.promiseFor(cached) as Promise<T>;
        let provider: CompiledProvider;
        try {
          provider = this.lookupInModule(compiled, token);
        } catch (error) {
          return Promise.reject(error);
        }
        const promise = this.resolveWithoutScope<T>(provider);
        const entry = this.stableEntry(provider);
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
    return buildDependencyGraphSnapshot(this.graph, this.dynamicEdges);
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
    this.syncBuilding.length = 0;
    this.dynamicEdges = undefined;
    this.dynamicEdgeKeys = undefined;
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
    return this.load(provider, undefined) as Promise<T>;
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

  /** 异步分发加载：Singleton 必须剥离调用方 scope，防止惰性单例捕获短生命周期请求作用域。 */
  private load(provider: CompiledProvider, scope: InstanceBucket | undefined): Promise<unknown> {
    const strategy = provider.strategy;
    if (strategy === "value") return this.promiseFor(this.valueEntry(provider));
    if (strategy === "alias") return this.load(provider.dependencies[0]!, scope);
    if (strategy === "transient") return this.startTransient(provider, scope);
    const isScoped = strategy === "scoped";
    const bucket = isScoped ? scope : this.appBucket;
    if (!bucket) {
      return Promise.reject(
        new ScopeViolationError(
          `Cannot resolve scoped provider "${provider.name}" without a ScopeContext. Resolve it through app.createScope().`,
          [provider.name],
        ),
      );
    }
    const existing = bucket.entries.get(provider);
    if (existing) return this.promiseFor(existing);
    return this.startCreation(provider, bucket, isScoped ? scope : undefined);
  }

  private startCreation(
    provider: CompiledProvider,
    bucket: InstanceBucket,
    scope: InstanceBucket | undefined,
  ): Promise<unknown> {
    const args = this.readyArgs(provider.dependencies, scope);
    if (args !== NOT_READY) {
      let instance: unknown;
      try {
        instance = this.construct(provider, args, scope);
      } catch (cause) {
        return Promise.reject(this.creationError(provider, cause));
      }
      const isAsyncFactory =
        provider.recipe.kind === "create" &&
        provider.recipe.from === "factory" &&
        isPromiseLike(instance);
      if (!isAsyncFactory) {
        this.adopt(provider, instance, scope);
        const promise = Promise.resolve(instance);
        bucket.entries.set(provider, readyEntry(instance, promise));
        return promise;
      }
      const entry = creatingEntry();
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      entry.promise = promise;
      bucket.entries.set(provider, entry);
      addPending(bucket, promise);
      Promise.resolve(instance).then(
        (value) => {
          this.adopt(provider, value, scope);
          entry.state = READY;
          entry.value = value;
          deletePending(bucket, promise);
          resolve(value);
        },
        (cause) => {
          deletePending(bucket, promise);
          if (bucket.entries.get(provider) === entry) bucket.entries.delete(provider);
          this.forgetEntry(entry);
          reject(this.creationError(provider, cause));
        },
      );
      return promise;
    }
    const entry = creatingEntry();
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    entry.promise = promise;
    bucket.entries.set(provider, entry);
    addPending(bucket, promise);
    this.create(provider, scope).then(
      (value) => {
        entry.state = READY;
        entry.value = value;
        deletePending(bucket, promise);
        resolve(value);
      },
      (error) => {
        deletePending(bucket, promise);
        if (bucket.entries.get(provider) === entry) bucket.entries.delete(provider);
        this.forgetEntry(entry);
        reject(error);
      },
    );
    return promise;
  }

  private startTransient(
    provider: CompiledProvider,
    scope: InstanceBucket | undefined,
  ): Promise<unknown> {
    const args = this.readyArgs(provider.dependencies, scope);
    if (args === NOT_READY) {
      const owner = scope ?? this.appBucket;
      const task = this.create(provider, scope);
      addPending(owner, task);
      return task.finally(() => deletePending(owner, task));
    }
    try {
      const instance = this.construct(provider, args, scope);
      const isAsyncFactory =
        provider.recipe.kind === "create" &&
        provider.recipe.from === "factory" &&
        isPromiseLike(instance);
      if (isAsyncFactory) {
        const owner = scope ?? this.appBucket;
        const task = Promise.resolve(instance).then(
          (value) => {
            this.adopt(provider, value, scope);
            return value;
          },
          (cause) => {
            throw this.creationError(provider, cause);
          },
        );
        addPending(owner, task);
        return task.finally(() => deletePending(owner, task));
      }
      this.adopt(provider, instance, scope);
      return Promise.resolve(instance);
    } catch (cause) {
      return Promise.reject(this.creationError(provider, cause));
    }
  }

  private loadSync(provider: CompiledProvider, scope: InstanceBucket | undefined): unknown {
    const cycle = this.syncBuilding.indexOf(provider);
    if (cycle !== -1) {
      throw new CircularDependencyError(
        [...this.syncBuilding.slice(cycle), provider].map(providerName),
      );
    }
    const strategy = provider.strategy;
    if (strategy === "value") return this.valueEntry(provider).value;
    if (strategy === "alias") return this.loadSync(provider.dependencies[0]!, scope);
    if (strategy === "transient")
      throw new ProviderNotReadyError(provider.name, "Transient providers require resolve()");
    const isScoped = strategy === "scoped";
    const bucket = isScoped ? scope : this.appBucket;
    if (!bucket) {
      throw new ScopeViolationError(
        `Cannot resolve scoped provider "${provider.name}" without a ScopeContext. Resolve it through app.createScope().`,
        [provider.name],
      );
    }
    const existing = bucket.entries.get(provider);
    if (existing) return this.readyValue(existing, provider);
    return this.createSync(provider, bucket, isScoped ? scope : undefined);
  }

  private createSync(
    provider: CompiledProvider,
    bucket: InstanceBucket,
    scope: InstanceBucket | undefined,
  ): unknown {
    this.syncBuilding.push(provider);
    try {
      const args: unknown[] = provider.dependencies.length
        ? new Array(provider.dependencies.length)
        : EMPTY_ARGS;
      for (let i = 0; i < provider.dependencies.length; i++) {
        const dependency = provider.dependencies[i];
        args[i] = dependency ? this.loadSync(dependency, scope) : undefined;
      }
      let instance: unknown;
      try {
        instance = this.construct(provider, args, scope);
      } catch (cause) {
        throw this.creationError(provider, cause);
      }
      const isAsyncFactory =
        provider.recipe.kind === "create" &&
        provider.recipe.from === "factory" &&
        isPromiseLike(instance);
      if (isAsyncFactory) {
        const entry = creatingEntry();
        entry.promise = Promise.resolve(instance).then(
          (value) => {
            this.adopt(provider, value, scope);
            return value;
          },
          (cause) => {
            throw this.creationError(provider, cause);
          },
        );
        bucket.entries.set(provider, entry);
        this.trackPending(bucket, provider, entry);
        entry.promise.catch(() => {});
        throw new ProviderNotReadyError(provider.name, "the factory returned a Promise");
      }
      bucket.entries.set(provider, readyEntry(instance));
      this.adopt(provider, instance, scope);
      return instance;
    } finally {
      this.syncBuilding.pop();
    }
  }

  private createEager(provider: CompiledProvider): true | false | Promise<void> {
    const recipe = provider.recipe;
    if (recipe.kind !== "create") return false;
    const args: unknown[] = provider.dependencies.length
      ? new Array(provider.dependencies.length)
      : EMPTY_ARGS;
    for (let i = 0; i < provider.dependencies.length; i++) {
      const value = this.readReady(provider.dependencies[i]);
      if (value === NOT_READY) return false;
      args[i] = value;
    }
    let instance: unknown;
    try {
      instance = this.construct(provider, args, undefined);
    } catch (cause) {
      throw this.creationError(provider, cause);
    }
    const isAsyncFactory = recipe.from === "factory" && isPromiseLike(instance);
    if (isAsyncFactory) {
      const entry = creatingEntry();
      entry.promise = Promise.resolve(instance).then(
        (value) => {
          this.adopt(provider, value, undefined);
          return value;
        },
        (cause) => {
          throw this.creationError(provider, cause);
        },
      );
      this.appBucket.entries.set(provider, entry);
      this.trackPending(this.appBucket, provider, entry);
      return entry.promise.then(() => undefined);
    }
    this.appBucket.entries.set(provider, readyEntry(instance));
    this.adopt(provider, instance, undefined);
    return true;
  }

  private readReady(
    provider: CompiledProvider | undefined,
    scope?: InstanceBucket,
  ): unknown | typeof NOT_READY {
    if (!provider) return undefined;
    const strategy = provider.strategy;
    if (strategy === "value")
      return provider.recipe.kind === "value" ? provider.recipe.value : undefined;
    if (strategy === "alias") return this.readReady(provider.dependencies[0], scope);
    if (strategy === "scoped") {
      if (!scope) return NOT_READY;
      const entry = scope.entries.get(provider);
      return entry?.state === READY ? entry.value : NOT_READY;
    }
    if (strategy !== "singleton") return NOT_READY;
    const entry = this.appBucket.entries.get(provider);
    return entry?.state === READY ? entry.value : NOT_READY;
  }

  private readyArgs(
    dependencies: readonly (CompiledProvider | undefined)[],
    scope: InstanceBucket | undefined,
  ): unknown[] | typeof NOT_READY {
    if (dependencies.length === 0) return EMPTY_ARGS;
    const args = new Array<unknown>(dependencies.length);
    for (let index = 0; index < dependencies.length; index++) {
      const value = this.readReady(dependencies[index], scope);
      if (value === NOT_READY) return NOT_READY;
      args[index] = value;
    }
    return args;
  }

  private async resolveDependencies(
    dependencies: readonly (CompiledProvider | undefined)[],
    scope: InstanceBucket | undefined,
  ): Promise<unknown[]> {
    if (dependencies.length === 0) return EMPTY_ARGS;
    const args = new Array<unknown>(dependencies.length);
    const waits: Promise<unknown>[] = [];
    const indexes: number[] = [];
    for (let index = 0; index < dependencies.length; index++) {
      const dependency = dependencies[index];
      if (!dependency) {
        args[index] = undefined;
        continue;
      }
      const value = this.readReady(dependency, scope);
      if (value !== NOT_READY) {
        args[index] = value;
        continue;
      }
      waits.push(this.load(dependency, scope));
      indexes.push(index);
    }
    if (waits.length) {
      const values = await Promise.all(waits);
      for (let index = 0; index < values.length; index++) args[indexes[index]!] = values[index];
    }
    return args;
  }

  private async create(
    provider: CompiledProvider,
    scope: InstanceBucket | undefined,
  ): Promise<unknown> {
    const recipe = provider.recipe;
    try {
      const args = await this.resolveDependencies(provider.dependencies, scope);
      if (recipe.kind !== "create")
        throw new Error("Only class and factory providers create instances.");
      const raw = this.construct(provider, args, scope);
      const instance = recipe.from === "factory" ? await raw : raw;
      this.adopt(provider, instance, scope);
      return instance;
    } catch (cause) {
      throw this.creationError(provider, cause);
    }
  }

  private construct(
    provider: CompiledProvider,
    args: unknown[],
    scope: InstanceBucket | undefined,
  ): unknown | Promise<unknown> {
    const recipe = provider.recipe;
    if (recipe.kind !== "create")
      throw new Error("Only class and factory providers create instances.");
    if (recipe.from === "factory") return recipe.make(args);
    const pushed = this.syncBuilding[this.syncBuilding.length - 1] !== provider;
    if (pushed) this.syncBuilding.push(provider);
    enterInjection(this, provider.module, scope);
    try {
      return new (recipe.ctor as new (...args: unknown[]) => unknown)(...args);
    } finally {
      leaveInjection();
      if (pushed) this.syncBuilding.pop();
    }
  }

  /** @internal 供构造期 inject() 调用；阻断 Singleton 直接或间接捕获 Scoped 实例。 */
  resolveInjected<T>(
    module: CompiledModule,
    token: InjectionToken<T>,
    scope: unknown,
    optional = false,
  ): T | undefined {
    let target = module.visible.get(token);
    if (!target) {
      if (optional) return undefined;
      const name = getTokenName(token);
      const privateOwner = module.imports.find((m) => m.local.has(token));
      if (privateOwner)
        throw new ProviderNotExportedError(name, module.name, [], privateOwner.name);
      target = this.graph.mock?.(token);
      if (!target) throw new ProviderNotFoundError(name, module.name);
      module.visible.set(token, target);
    }
    if (target.scope === "scoped") {
      for (let i = this.syncBuilding.length - 1; i >= 0; i--) {
        const frame = this.syncBuilding[i]!;
        if (frame.scope === "singleton") {
          const path = [...this.syncBuilding.slice(i).map(providerName), target.name];
          throw new ScopeViolationError(
            `Singleton provider "${frame.name}" cannot depend on scoped provider "${target.name}". Inject a scope-aware resolver or move the dependent provider to scoped scope.`,
            path,
          );
        }
        if (frame.scope !== "transient") break;
      }
    }
    const caller = this.syncBuilding[this.syncBuilding.length - 1];
    if (caller !== undefined) {
      const edgeKey = `${caller.name}\0${target.name}`;
      let keys = this.dynamicEdgeKeys;
      if (keys === undefined) {
        keys = new Set();
        this.dynamicEdgeKeys = keys;
        this.dynamicEdges = [];
      }
      if (!keys.has(edgeKey)) {
        keys.add(edgeKey);
        this.dynamicEdges!.push({ from: caller.name, to: target.name });
      }
    }
    return this.loadSync(target, scope as InstanceBucket | undefined) as T;
  }

  private adopt(
    provider: CompiledProvider,
    instance: unknown,
    scope: InstanceBucket | undefined,
  ): void {
    if (!isObject(instance)) return;
    const name = provider.name;
    if (findDisposer(instance) !== undefined) {
      const owner = provider.scope === "singleton" || !scope ? this.appBucket : scope;
      owner.owned.push({ instance, provider: name });
    }
    if (provider.scope === "singleton") this.indexHooks(instance, name);
    if (this.diagnostics) {
      reportDiagnostic(this.diagnostics, { type: "provider.instance.created", provider: name });
    }
  }

  private indexHooks(instance: object, name: string): void {
    const value = instance as Record<string, unknown>;
    const init = typeof value.onModuleInit === "function";
    const bootstrap = typeof value.onApplicationBootstrap === "function";
    const ready = typeof value.onApplicationReady === "function";
    const shutdown = typeof value.onApplicationShutdown === "function";
    const destroy = typeof value.onModuleDestroy === "function";
    if (!init && !bootstrap && !ready && !shutdown && !destroy) return;
    const target: HookTarget = { instance, name };
    if (init) this.initHooks.push(target);
    if (bootstrap) this.bootstrapHooks.push(target);
    if (ready) this.readyHooks.push(target);
    if (shutdown) this.shutdownHooks.push(target);
    if (destroy) this.destroyHooks.push(target);
  }

  private creationError(provider: CompiledProvider, cause: unknown): ProviderCreationError {
    if (cause instanceof ProviderCreationError) {
      return new ProviderCreationError([provider.name, ...cause.providerPath], cause.cause);
    }
    return new ProviderCreationError([provider.name], cause);
  }

  private valueEntry(provider: CompiledProvider): InstanceEntry {
    let entry = this.appBucket.entries.get(provider);
    if (!entry) {
      entry = readyEntry(provider.recipe.kind === "value" ? provider.recipe.value : undefined);
      this.appBucket.entries.set(provider, entry);
    }
    return entry;
  }

  private stableEntry(
    provider: CompiledProvider,
    scope?: InstanceBucket,
  ): InstanceEntry | undefined {
    switch (provider.strategy) {
      case "value":
      case "singleton":
        return this.appBucket.entries.get(provider);
      case "scoped":
        return scope?.entries.get(provider);
      case "alias":
        return this.stableEntry(provider.dependencies[0]!, scope);
      default:
        return undefined;
    }
  }

  private promiseFor(entry: InstanceEntry): Promise<unknown> {
    if (entry.promise) return entry.promise;
    entry.promise = Promise.resolve(entry.value);
    return entry.promise;
  }

  private readyValue(entry: InstanceEntry, provider: CompiledProvider): unknown {
    if (entry.state === READY) return entry.value;
    throw new ProviderNotReadyError(provider.name, "an asynchronous creation is in progress");
  }

  private trackPending(
    bucket: InstanceBucket,
    provider: CompiledProvider,
    entry: InstanceEntry,
  ): void {
    const promise = entry.promise!;
    addPending(bucket, promise);
    promise.then(
      (value) => {
        entry.state = READY;
        entry.value = value;
        deletePending(bucket, promise);
      },
      () => {
        deletePending(bucket, promise);
        if (bucket.entries.get(provider) === entry) bucket.entries.delete(provider);
        this.forgetEntry(entry);
      },
    );
  }

  private forgetEntry(entry: InstanceEntry): void {
    for (const [token, cached] of this.rootEntries) {
      if (cached === entry) this.rootEntries.delete(token);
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
