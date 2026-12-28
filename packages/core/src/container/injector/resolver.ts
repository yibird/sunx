// @sunxjs/transform-ignore
import { isPromiseLike } from "../../internal/promise.ts";
import type { InjectionToken } from "../../contracts.ts";
import { reportDiagnostic, type DiagnosticSink } from "../../diagnostics.ts";
import {
  CircularDependencyError,
  ProviderCreationError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderNotReadyError,
  ScopeViolationError,
} from "../../error.ts";
import { providerName, providerNotFoundHint } from "../../module/lookup.ts";
import type { CompiledGraph, CompiledModule, CompiledProvider } from "../../module/graph.ts";
import { getTokenName } from "../../token.ts";
import { enterInjection, leaveInjection } from "../inject.ts";
import {
  addPending,
  creatingEntry,
  deletePending,
  EMPTY_ARGS,
  findDisposer,
  isObject,
  NOT_READY,
  READY,
  readyEntry,
  type HookTarget,
  type InstanceBucket,
  type InstanceEntry,
} from "./slots.ts";
import { isFunc } from "../../internal/is.ts";

interface ProviderResolverHost {
  readonly appBucket: InstanceBucket;
  readonly initHooks: HookTarget[];
  readonly bootstrapHooks: HookTarget[];
  readonly readyHooks: HookTarget[];
  readonly shutdownHooks: HookTarget[];
  readonly destroyHooks: HookTarget[];
  readonly rootEntries: Map<InjectionToken, InstanceEntry>;
  readonly graph: CompiledGraph;
  readonly diagnostics: DiagnosticSink | undefined;
}

/** 执行 Provider 创建、依赖解析和实例入槽，记录运行期注入边。 */
export class ProviderResolver {
  constructor(private readonly host: ProviderResolverHost) {}

  /** 当前同步构造调用栈，用于检测 `inject()` 与同步创建链上的循环依赖。 */
  private readonly syncBuilding: CompiledProvider[] = [];
  dynamicEdges: Array<{ readonly from: string; readonly to: string }> | undefined;
  private dynamicEdgeKeys: Set<string> | undefined;

  clear(): void {
    this.syncBuilding.length = 0;
    this.dynamicEdges = undefined;
    this.dynamicEdgeKeys = undefined;
  }

  /** 异步分发加载：Singleton 必须剥离调用方 scope，防止惰性单例捕获短生命周期请求作用域。 */
  load(provider: CompiledProvider, scope: InstanceBucket | undefined): Promise<unknown> {
    const strategy = provider.strategy;
    if (strategy === "value") return this.promiseFor(this.valueEntry(provider));
    if (strategy === "alias") return this.load(provider.dependencies[0]!, scope);
    if (strategy === "transient") return this.startTransient(provider, scope);
    const isScoped = strategy === "scoped";
    const bucket = isScoped ? scope : this.host.appBucket;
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
      const owner = scope ?? this.host.appBucket;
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
        const owner = scope ?? this.host.appBucket;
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

  loadSync(provider: CompiledProvider, scope: InstanceBucket | undefined): unknown {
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
    const bucket = isScoped ? scope : this.host.appBucket;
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

  createEager(provider: CompiledProvider): true | false | Promise<void> {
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
      this.host.appBucket.entries.set(provider, entry);
      this.trackPending(this.host.appBucket, provider, entry);
      return entry.promise.then(() => undefined);
    }
    this.host.appBucket.entries.set(provider, readyEntry(instance));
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
    const entry = this.host.appBucket.entries.get(provider);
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
      target = this.host.graph.mock?.(token);
      if (!target) {
        const hint = providerNotFoundHint(this.host.graph.modules, module, token, name);
        throw new ProviderNotFoundError(name, module.name, [], hint);
      }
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
      const owner = provider.scope === "singleton" || !scope ? this.host.appBucket : scope;
      owner.owned.push({ instance, provider: name });
    }
    if (provider.scope === "singleton") this.indexHooks(instance, name);
    if (this.host.diagnostics) {
      reportDiagnostic(this.host.diagnostics, {
        type: "provider.instance.created",
        provider: name,
      });
    }
  }

  private indexHooks(instance: object, name: string): void {
    const value = instance as Record<string, unknown>;
    const init = isFunc(value.onModuleInit);
    const bootstrap = isFunc(value.onApplicationBootstrap);
    const ready = isFunc(value.onApplicationReady);
    const shutdown = isFunc(value.onApplicationShutdown);
    const destroy = isFunc(value.onModuleDestroy);
    if (!init && !bootstrap && !ready && !shutdown && !destroy) return;
    const target: HookTarget = { instance, name };
    if (init) this.host.initHooks.push(target);
    if (bootstrap) this.host.bootstrapHooks.push(target);
    if (ready) this.host.readyHooks.push(target);
    if (shutdown) this.host.shutdownHooks.push(target);
    if (destroy) this.host.destroyHooks.push(target);
  }

  private creationError(provider: CompiledProvider, cause: unknown): ProviderCreationError {
    if (cause instanceof ProviderCreationError) {
      return new ProviderCreationError([provider.name, ...cause.providerPath], cause.cause);
    }
    return new ProviderCreationError([provider.name], cause);
  }

  private valueEntry(provider: CompiledProvider): InstanceEntry {
    let entry = this.host.appBucket.entries.get(provider);
    if (!entry) {
      entry = readyEntry(provider.recipe.kind === "value" ? provider.recipe.value : undefined);
      this.host.appBucket.entries.set(provider, entry);
    }
    return entry;
  }

  stableEntry(provider: CompiledProvider, scope?: InstanceBucket): InstanceEntry | undefined {
    switch (provider.strategy) {
      case "value":
      case "singleton":
        return this.host.appBucket.entries.get(provider);
      case "scoped":
        return scope?.entries.get(provider);
      case "alias":
        return this.stableEntry(provider.dependencies[0]!, scope);
      default:
        return undefined;
    }
  }

  promiseFor(entry: InstanceEntry): Promise<unknown> {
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
    for (const [token, cached] of this.host.rootEntries) {
      if (cached === entry) this.host.rootEntries.delete(token);
    }
  }
}
