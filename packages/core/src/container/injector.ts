// @sunxjs/transform-ignore
import type { InjectionToken, ModuleInput } from "../contracts.ts";
import type { DependencyGraphSnapshot, DiagnosticSink, ProviderNode } from "../diagnostics.ts";
import { reportDiagnostic } from "../diagnostics.ts";
import {
  ApplicationStateError,
  CircularDependencyError,
  LifecycleError,
  ModuleDefinitionError,
  ProviderCreationError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderNotReadyError,
  ScopeViolationError,
} from "../error.ts";
import { enterInjection, leaveInjection } from "./inject.ts";
import {
  providerName,
  tryLookup,
  type ClassProviderDescriptor,
  type CompiledGraph,
  type CompiledModule,
  type CompiledProvider,
  type ModuleRef,
} from "../module.ts";
import type { ScopeContext, ScopeKind } from "../scope.ts";
import { getTokenName } from "../token.ts";

type HookName =
  | "onModuleInit"
  | "onApplicationBootstrap"
  | "onApplicationReady"
  | "onApplicationShutdown"
  | "onModuleDestroy";

interface OwnedInstance {
  readonly instance: object;
  readonly provider: string;
}

interface HookTarget {
  readonly instance: object;
  readonly name: string;
}

const CREATING = 0;
const READY = 1;

/** 一个缓存边界内的实例槽。三个字段始终存在，保持单态形状便于 JIT。 */
interface InstanceEntry {
  state: typeof CREATING | typeof READY;
  value: unknown;
  promise: Promise<unknown> | undefined;
}

class InstanceSlot implements InstanceEntry {
  state: typeof CREATING | typeof READY;
  value: unknown;
  promise: Promise<unknown> | undefined;

  constructor(
    state: typeof CREATING | typeof READY,
    value: unknown,
    promise: Promise<unknown> | undefined,
  ) {
    this.state = state;
    this.value = value;
    this.promise = promise;
  }
}

function readyEntry(value: unknown, promise?: Promise<unknown>): InstanceEntry {
  return new InstanceSlot(READY, value, promise);
}

function creatingEntry(): InstanceEntry {
  return new InstanceSlot(CREATING, undefined, undefined);
}

interface InstanceBucket {
  readonly entries: Map<CompiledProvider, InstanceEntry>;
  /** 仅记录实现了 `dispose()` 的受管实例，避免高频无状态 Transient 造成内存无限增长。 */
  readonly owned: OwnedInstance[];
  /** 正在进行中的异步创建 Promise 集合；按需懒创建以减少纯同步作用域的堆分配。 */
  pending: Set<Promise<unknown>> | undefined;
}

interface RuntimeScope extends InstanceBucket {
  readonly id: number;
  readonly kind: ScopeKind;
  dispose(): Promise<void>;
}

const NOT_READY = Symbol("sunx:not-ready");
/** 零依赖 Provider 共享的只读空参数数组，避免热路径反复分配 `new Array(0)`。 */
const EMPTY_ARGS: unknown[] = [];
const RESOLVED_VOID: Promise<void> = Promise.resolve();

function resolveStrategy(provider: CompiledProvider): CompiledProvider["strategy"] {
  let current = provider;
  while (current.strategy === "alias") {
    const next = current.dependencies[0];
    if (!next) break;
    current = next;
  }
  return current.strategy;
}

function isObject(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

type TeardownHook = () => unknown;

/**
 * 读取实例的释放方法；优先级：`dispose()` > `[Symbol.asyncDispose]()` > `[Symbol.dispose]()`。
 * 同一实例仅执行最高优先级的一个，避免重复释放。
 */
function findDisposer(instance: object): TeardownHook | undefined {
  const candidate = instance as {
    dispose?: unknown;
    [Symbol.asyncDispose]?: unknown;
    [Symbol.dispose]?: unknown;
  };
  if (typeof candidate.dispose === "function") return candidate.dispose as TeardownHook;
  if (typeof candidate[Symbol.asyncDispose] === "function")
    return candidate[Symbol.asyncDispose] as TeardownHook;
  if (typeof candidate[Symbol.dispose] === "function")
    return candidate[Symbol.dispose] as TeardownHook;
  return undefined;
}

function addPending(bucket: InstanceBucket, promise: Promise<unknown>): void {
  (bucket.pending ??= new Set()).add(promise);
}

function deletePending(bucket: InstanceBucket, promise: Promise<unknown>): void {
  bucket.pending?.delete(promise);
}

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
  /** 按模块共享的 Token → CompiledProvider 查找缓存，供 ModuleRef 与模块级 Scope 复用。 */
  private readonly moduleLookups = new Map<CompiledModule, Map<InjectionToken, CompiledProvider>>();
  /** 按模块缓存 ModuleRef 及其 tokenEntries，便于重复读取并确保 destroy() 彻底清空引用。 */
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

  /** 标记容器已关闭（如关闭超时失败时调用），阻断残留句柄继续解析并释放全部内部缓存与引用。 */
  markClosed(): void {
    this.closed = true;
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

  /**
   * 根路径慢速同步读取：解析并创建惰性同步单例。
   * 即使同步调用因工厂返回 Promise 而抛出 `ProviderNotReadyError`，仍将 `CREATING` 槽写入 `rootEntries`，
   * 保证后续 `resolve()` 复用同一创建中 Promise，避免重复执行异步工厂。
   */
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

  /** 创建一个请求/任务级作用域；实例由调用方在结束时 `dispose()`。 */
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
      runtime = {
        id,
        kind,
        entries,
        owned,
        pending: undefined,
        dispose,
      };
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
          await this.disposeOwned(instance, provider, errors);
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

  /** 按依赖顺序创建所有标记为 eager 的 Singleton；依赖就绪时同步构造，已由 `inject()` 提前创建的直接跳过。 */
  async initSingletons(): Promise<void> {
    for (const provider of this.graph.order) {
      if (!(provider.scope === "singleton" && provider.recipe.kind === "create" && provider.eager))
        continue;
      // 若前序 eager 单例在构造期通过 `inject()` 或 `MODULES` 提前触发了本单例，复用已有槽避免双重实例化。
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

  /** 返回指定模块可见范围内的解析句柄（按模块缓存并在容器销毁时清理）；未知定义或容器已关闭时抛错。 */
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

  /** 只读取编译结果：按模块顺序列出 class Provider（结果缓存复用），不解析或创建实例。 */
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
          Object.freeze({
            module: module.definition,
            token: provider.token,
            ctor: recipe.ctor,
          }),
        );
      }
    }
    this.cachedClassProviders = Object.freeze(descriptors);
    return this.cachedClassProviders;
  }

  /** 返回当前容器 `appBucket` 中已落定的对象引用（不触发 lazy 创建，去重后冻结）。 */
  settledSingletons(): readonly unknown[] {
    if (this.closed)
      throw new ApplicationStateError(
        "Cannot inspect settled singletons after the container is closed.",
      );
    const seen = new Set<object>();
    for (const entry of this.appBucket.entries.values()) {
      if (entry.state === READY && isObject(entry.value)) {
        seen.add(entry.value);
      }
    }
    return Object.freeze([...seen]);
  }

  async moduleInit(): Promise<void> {
    for (const target of this.initHooks) {
      await this.invoke("onModuleInit", target.instance, target.name);
    }
  }

  async bootstrap(): Promise<void> {
    for (const target of this.bootstrapHooks) {
      await this.invoke("onApplicationBootstrap", target.instance, target.name);
    }
  }

  /** 所有 bootstrap 钩子成功后按创建顺序执行 ready 钩子；失败向上传播并触发启动回滚。 */
  async ready(): Promise<void> {
    for (const target of this.readyHooks) {
      await this.invoke("onApplicationReady", target.instance, target.name);
    }
  }

  /** 逆创建顺序执行应用关闭钩子；全部尝试后再汇总错误。重复调用无操作。 */
  async shutdown(): Promise<void> {
    if (this.shutdownDone || this.destroyDone) return;
    this.shutdownDone = true;
    const errors: unknown[] = [];
    for (const target of [...this.shutdownHooks].reverse()) {
      try {
        await this.invoke("onApplicationShutdown", target.instance, target.name);
      } catch (cause) {
        errors.push(cause);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Errors while shutting down application.");
  }

  /** 逆创建顺序执行模块销毁与显式释放；单个失败不阻止其余资源释放。 */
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
        await this.invoke("onModuleDestroy", target.instance, target.name);
      } catch (cause) {
        errors.push(cause);
      }
    }
    for (let index = this.appBucket.owned.length - 1; index >= 0; index--) {
      const { instance, provider } = this.appBucket.owned[index]!;
      await this.disposeOwned(instance, provider, errors);
    }
    this.appBucket.owned.length = 0;
    this.appBucket.entries.clear();
    this.appBucket.pending = undefined;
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
    if (errors.length)
      throw new AggregateError(errors, "Errors while destroying application resources.");
  }

  /** 是否存在尚未释放的活动作用域（供启动回滚在无作用域时跳过多余微任务）。 */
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

  /** 返回深度冻结的依赖图只读快照，防止调用方修改影响诊断结果。 */
  snapshot(): DependencyGraphSnapshot {
    const edges: Array<{ readonly from: string; readonly to: string }> = [];
    for (let i = 0; i < this.graph.order.length; i++) {
      const provider = this.graph.order[i]!;
      for (let j = 0; j < provider.dependencies.length; j++) {
        const dependency = provider.dependencies[j];
        if (dependency) {
          edges.push(Object.freeze({ from: provider.name, to: dependency.name }));
        }
      }
    }
    if (this.dynamicEdges !== undefined && this.dynamicEdges.length > 0) {
      const seen = new Set<string>();
      for (const edge of edges) {
        seen.add(`${edge.from}\0${edge.to}`);
      }
      for (const edge of this.dynamicEdges) {
        const key = `${edge.from}\0${edge.to}`;
        if (!seen.has(key)) {
          seen.add(key);
          edges.push(Object.freeze({ from: edge.from, to: edge.to }));
        }
      }
    }
    const modulesSnapshot = new Array(this.graph.modules.length);
    for (let i = 0; i < this.graph.modules.length; i++) {
      const mod = this.graph.modules[i]!;
      const importNames = new Array<string>(mod.imports.length);
      for (let j = 0; j < mod.imports.length; j++) importNames[j] = mod.imports[j]!.name;
      modulesSnapshot[i] = Object.freeze({
        name: mod.name,
        imports: Object.freeze(importNames),
        ...(mod.global ? { global: true } : {}),
      });
    }
    const providersSnapshot = new Array<ProviderNode>(this.graph.order.length);
    for (let i = 0; i < this.graph.order.length; i++) {
      const provider = this.graph.order[i]!;
      const providerKind: ProviderNode["kind"] =
        provider.recipe.kind === "create" ? provider.recipe.from : provider.recipe.kind;
      providersSnapshot[i] = Object.freeze({
        token: getTokenName(provider.token),
        module: provider.module.name,
        scope: provider.scope,
        kind: providerKind,
      });
    }
    return Object.freeze({
      modules: Object.freeze(modulesSnapshot),
      providers: Object.freeze(providersSnapshot),
      edges: Object.freeze(edges),
    });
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
    // Singleton 始终在无 scope 上下文中构建，杜绝通过 `inject()` 或 Transient 链捕获请求级实例。
    return this.startCreation(provider, bucket, isScoped ? scope : undefined);
  }

  /**
   * 异步 API 的首次创建：依赖均已就绪时先尝试同步构造，若返回非 thenable 则直接落槽，
   * 彻底跳过 `Promise.withResolvers()`、`Set` 与 `.then()` 闭包分配；
   * 仅在存在未就绪依赖或异步工厂时进入并发去重 Promise 路径。
   */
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

  /**
   * Transient 不缓存，但依赖就绪时同样同步构造且不分配追踪闭包；
   * 若进入异步路径，登记到所属 bucket.pending，确保 `scope.dispose()` / `app.close()` 等待其落定。
   */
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

  /** 同步分发加载：优先检测 `syncBuilding` 循环栈，并对 Singleton 剥离调用方 scope。 */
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

  /**
   * 同步构造路径：若工厂意外返回 Promise，仍将其登记为 CREATING 槽供后续 `resolve()` 复用，
   * 并立即向同步调用方抛出 `ProviderNotReadyError`。
   */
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
        entry.promise.catch(() => {
          /* 同步调用方已收到 NotReady；后续 resolve 仍会看到拒绝 */
        });
        throw new ProviderNotReadyError(provider.name, "the factory returned a Promise");
      }
      bucket.entries.set(provider, readyEntry(instance));
      this.adopt(provider, instance, scope);
      return instance;
    } finally {
      this.syncBuilding.pop();
    }
  }

  /**
   * eager 启动快路径：依赖都已就绪时同步构造，避免每个节点创建 Promise/微任务；
   * 任一依赖未就绪（异步、lazy、transient 等）时返回 false，由调用方回退到异步路径。
   */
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

  /** 同步读取已就绪的依赖值；Optional 缺失返回 undefined。 */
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

  /** 所有依赖都已就绪时返回参数数组，否则返回 NOT_READY（无副作用）。 */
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

  /** 仅等待尚未就绪的依赖，已就绪的参数直接填入。 */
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

  /** 完整异步创建路径：解析全部依赖后构造实例（仅对 factory 等待 Promise，不对 thenable class 解包）。 */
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

  /**
   * 类构造期间安装同步注入上下文并压入 `syncBuilding` 栈以检测 `inject()` 循环依赖；
   * 工厂 Provider 显式声明依赖，不安装注入上下文。
   */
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

  /** @internal 供构造期 inject() 调用；导入但未导出的 Token 会报告 `ProviderNotExportedError`（`optional: true` 时返回 `undefined`）。 */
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
      // 从当前同步构造帧向上穿过连续 transient，阻断 Singleton 直接或间接通过 inject() 捕获 Scoped 实例。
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

  /**
   * 登记已创建实例的释放归属、生命周期钩子与诊断事件。
   * 仅将具备释放方法（`dispose` / `Symbol.asyncDispose` / `Symbol.dispose`）的实例加入 `owned`，彻底避免高频 Transient 无界累积导致 OOM。
   */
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

  /** 只在实例创建时检查一次钩子，后续生命周期阶段直接遍历对应索引。 */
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

  /** 读取可用于 Token 级热缓存的实例槽（Transient 不缓存，Alias 追踪至目标）。 */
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

  /** 登记异步创建 Promise 生命周期：成功后转为 READY，失败后移除槽位允许后续重试。 */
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

  /** 创建失败后清理根缓存中指向该失败槽的映射，避免缓存已拒绝的 Promise。 */
  private forgetEntry(entry: InstanceEntry): void {
    for (const [token, cached] of this.rootEntries) {
      if (cached === entry) this.rootEntries.delete(token);
    }
  }

  private lookupRoot(token: InjectionToken): CompiledProvider {
    let provider = this.rootLookups.get(token);
    if (!provider) {
      const result = tryLookup(this.graph.root, token);
      if (result.found) {
        provider = result.provider;
      } else if (result.privateOwner) {
        const name = getTokenName(token);
        throw new ProviderNotExportedError(
          name,
          this.graph.root.name,
          [`${this.graph.root.name}.${name}`],
          result.privateOwner.name,
        );
      } else if (this.graph.mock) {
        const mocked = this.graph.mock(token);
        if (mocked !== undefined) {
          this.rootLookups.set(token, mocked);
          return mocked;
        }
        const name = getTokenName(token);
        throw new ProviderNotFoundError(name, this.graph.root.name, [
          `${this.graph.root.name}.${name}`,
        ]);
      } else {
        const name = getTokenName(token);
        throw new ProviderNotFoundError(name, this.graph.root.name, [
          `${this.graph.root.name}.${name}`,
        ]);
      }
      this.rootLookups.set(token, provider);
    }
    return provider;
  }

  /** 在指定模块共享的查找表中按 Token 查找可见 Provider。 */
  private lookupInModule(module: CompiledModule, token: InjectionToken): CompiledProvider {
    let table = this.moduleLookups.get(module);
    if (!table) {
      table = new Map();
      this.moduleLookups.set(module, table);
    }
    let provider = table.get(token);
    if (!provider) {
      const result = tryLookup(module, token);
      if (result.found) {
        provider = result.provider;
      } else if (result.privateOwner) {
        const name = getTokenName(token);
        throw new ProviderNotExportedError(
          name,
          module.name,
          [`${module.name}.${name}`],
          result.privateOwner.name,
        );
      } else if (this.graph.mock) {
        const mocked = this.graph.mock(token);
        if (mocked !== undefined) {
          table.set(token, mocked);
          return mocked;
        }
        const name = getTokenName(token);
        throw new ProviderNotFoundError(name, module.name, [`${module.name}.${name}`]);
      } else {
        const name = getTokenName(token);
        throw new ProviderNotFoundError(name, module.name, [`${module.name}.${name}`]);
      }
      table.set(token, provider);
    }
    return provider;
  }

  private async invoke(hook: HookName, instance: object, provider: string): Promise<void> {
    const candidate = (instance as Record<string, unknown>)[hook];
    if (typeof candidate !== "function") return;
    try {
      await (candidate as () => unknown).call(instance);
    } catch (cause) {
      if (this.diagnostics) {
        reportDiagnostic(this.diagnostics, {
          type: "lifecycle.hook.failed",
          hook,
          provider,
          error: cause,
        });
      }
      throw new LifecycleError(hook, provider, cause);
    }
  }

  private async disposeOwned(instance: object, provider: string, errors: unknown[]): Promise<void> {
    const dispose = findDisposer(instance);
    if (dispose === undefined || this.disposed.has(instance)) return;
    this.disposed.add(instance);
    if (this.diagnostics) {
      reportDiagnostic(this.diagnostics, { type: "provider.instance.disposed", provider });
    }
    try {
      await dispose.call(instance);
    } catch (cause) {
      if (this.diagnostics) {
        reportDiagnostic(this.diagnostics, {
          type: "lifecycle.hook.failed",
          hook: "dispose",
          provider,
          error: cause,
        });
      }
      errors.push(new LifecycleError("dispose", provider, cause));
    }
  }
}
