import {
  packageLogger,
  type Disposable,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import { silenceRejection } from "@sunxjs/core/internal";
import type {
  ExecuteOptions,
  ResilienceContext,
  ResilienceObserver,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
  ResilienceRuntimeHooks,
} from "./contracts.ts";
import {
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResiliencePolicyNotFoundError,
} from "./errors.ts";
import {
  assertObject,
  assertPolicyName,
  DYNAMIC_OBSERVER_ACTIVE,
  mergeRuntimeHooks,
} from "./internal/utils.ts";
import { BulkheadPolicy, type BulkheadPolicyOptions } from "./policies/bulkhead.ts";
import { CircuitBreakerPolicy, type CircuitBreakerOptions } from "./policies/circuit-breaker.ts";
import { FallbackPolicy, type FallbackPolicyOptions } from "./policies/fallback.ts";
import { HedgePolicy, type HedgePolicyOptions } from "./policies/hedge.ts";
import { RateLimiterPolicy, type RateLimiterOptions } from "./policies/rate-limiter.ts";
import { RetryPolicy, type RetryPolicyOptions } from "./policies/retry.ts";
import { TimeoutPolicy, type TimeoutPolicyOptions } from "./policies/timeout.ts";

declare const policyKeyBrand: unique symbol;

/**
 * 强类型策略键：绑定命名策略的名称与其具体 `ResiliencePolicy` 类型，
 * 供 `registry.register/get/find/execute` 与 `@UseResilience(key)` 实现零手写泛型、防拼写错误的引用。
 */
export interface PolicyKey<P extends ResiliencePolicy<any> = ResiliencePolicy<any>> {
  readonly name: string;
  readonly "~sunx.resilience": "policy-key";
  readonly [policyKeyBrand]?: P;
}

/** 创建强类型策略键。 */
export function createPolicyKey<P extends ResiliencePolicy<any> = ResiliencePolicy<any>>(
  name: string,
): PolicyKey<P> {
  return Object.freeze({
    name: assertPolicyName(name, ""),
    "~sunx.resilience": "policy-key" as const,
  });
}

/** 提取策略名称（兼容裸字符串或 `PolicyKey`）。 */
export function resolvePolicyKeyName(nameOrKey: string | PolicyKey<any>): string {
  if (typeof nameOrKey === "string") return nameOrKey;
  if (
    typeof nameOrKey === "object" &&
    nameOrKey !== null &&
    (nameOrKey as { "~sunx.resilience"?: unknown })["~sunx.resilience"] === "policy-key" &&
    typeof nameOrKey.name === "string"
  ) {
    return nameOrKey.name;
  }
  return nameOrKey as unknown as string;
}

/**
 * 策略注册项：可直接传入已构建的 `ResiliencePolicy`，
 * 或传入接收注册中心共享运行时 hooks（`logger`/`eventBus`/`observers`/`clock`）的工厂函数。
 */
export type ResiliencePolicyDefinition<P extends ResiliencePolicy<any> = ResiliencePolicy<any>> =
  P | ((hooks: ResilienceRuntimeHooks) => P);

/** `ResilienceRegistry` 构造选项。 */
export interface ResilienceRegistryOptions extends ResilienceRuntimeHooks {
  /** 预注册的命名策略映射表（如 `{ paymentApi: (hooks) => compose(...) }`）。 */
  readonly policies?: Readonly<Record<string, ResiliencePolicyDefinition>>;
}

/** 内部符号：供 `httpResilience({ registry })` 注册路由装饰器创建的受管策略销毁钩子。 */
export const REGISTER_DISPOSABLE = Symbol.for("sunx.resilience.registry.registerDisposable");

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/**
 * 弹性策略注册中心与门面服务：
 * - 统一管理命名策略及其生命周期（接入 Core `onApplicationShutdown`/`onModuleDestroy`/`dispose`/`Symbol.asyncDispose`）；
 * - 向工厂创建的策略自动注入模块级 `Logger`、`EventBus`、`ResilienceObserver` 与时钟；
 * - 提供 `snapshots()` 聚合全部策略健康快照，便于暴露给健康检查或运维监控接口。
 */
export class ResilienceRegistry implements OnApplicationShutdown, OnModuleDestroy, Disposable {
  readonly #hooks: ResilienceRuntimeHooks;
  readonly #initialObservers: readonly ResilienceObserver[];
  readonly #telemetryObservers: ResilienceObserver[] = [];
  #telemetrySources: Set<unknown> | undefined;
  readonly #policies = new Map<string, ResiliencePolicy<any>>();
  readonly #disposables = new Set<() => void | Promise<void>>();
  #closed = false;

  constructor(options: ResilienceRegistryOptions = {}) {
    assertObject(options, "ResilienceRegistry options must be an object.");
    const logger: Logger | undefined = options.logger
      ? packageLogger(options.logger, "resilience")
      : undefined;
    const initialObservers: ResilienceObserver[] = [];
    if (options.observer) initialObservers.push(options.observer);
    if (options.observers) {
      for (const obs of options.observers) {
        if (obs) initialObservers.push(obs);
      }
    }
    this.#initialObservers = Object.freeze(initialObservers);

    const dynamicObservers = this.#telemetryObservers;
    const dynamicForwarder: ResilienceObserver = {
      onObservation(observation): void {
        for (const obs of dynamicObservers) {
          try {
            silenceRejection(obs.onObservation(observation));
          } catch {
            // 隔离动态观测器同步异常
          }
        }
      },
    };
    Object.defineProperty(dynamicForwarder, DYNAMIC_OBSERVER_ACTIVE, {
      value: () => dynamicObservers.length > 0,
      enumerable: false,
    });
    const observers: ResilienceObserver[] = [...initialObservers, dynamicForwarder];

    this.#hooks = Object.freeze({
      ...(logger ? { logger } : {}),
      ...(options.eventBus ? { eventBus: options.eventBus } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
      observers: Object.freeze(observers),
    });

    if (options.policies !== undefined) {
      assertObject(options.policies, "ResilienceRegistry policies must be an object.");
      for (const [name, definition] of Object.entries(options.policies)) {
        this.register(name, definition);
      }
    }
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `ResilienceObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: ResilienceObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onObservation !== "function"
    ) {
      throw new ResilienceConfigurationError("Resilience observer must implement onObservation().");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (
      this.#initialObservers.includes(observer) ||
      this.#telemetryObservers.includes(observer)
    ) {
      return;
    }
    this.#telemetryObservers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#initialObservers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      for (const obs of this.#telemetryObservers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }

  /** 返回注册中心共享的运行期观测与日志 hooks，便于手工组合自定义策略。 */
  get hooks(): ResilienceRuntimeHooks {
    return this.#hooks;
  }

  /** 返回当前已注册的全部策略名称列表。 */
  names(): readonly string[] {
    return Object.freeze([...this.#policies.keys()]);
  }

  /** 检查指定名称或 `PolicyKey` 的策略是否已注册。 */
  has(nameOrKey: string | PolicyKey<any>): boolean {
    return this.#policies.has(resolvePolicyKeyName(nameOrKey));
  }

  /** 注册命名策略（支持字符串名或 `PolicyKey<P>`、实例或工厂函数）；同名注册若不传 `overwrite: true` 会抛出配置错误。 */
  register<P extends ResiliencePolicy<any>>(
    nameOrKey: string | PolicyKey<P>,
    definition: P | ((hooks: ResilienceRuntimeHooks) => P),
    options: { readonly overwrite?: boolean } = {},
  ): P {
    this.#assertOpen();
    const normalized = assertPolicyName(resolvePolicyKeyName(nameOrKey), "");
    if (!options.overwrite && this.#policies.has(normalized)) {
      throw new ResilienceConfigurationError(
        `Resilience policy "${normalized}" is already registered.`,
      );
    }
    const policy = typeof definition === "function" ? definition(this.#hooks) : definition;
    if (!policy || typeof policy.execute !== "function") {
      throw new ResilienceConfigurationError(
        `Registered policy "${normalized}" must implement ResiliencePolicy.execute().`,
      );
    }
    this.#policies.set(normalized, policy);
    return policy;
  }

  /** 按名称或 `PolicyKey<P>` 获取已注册策略，不存在时抛出 `ResiliencePolicyNotFoundError`。 */
  get<P extends ResiliencePolicy<any>>(key: PolicyKey<P>): P;
  get<P extends ResiliencePolicy<any> = ResiliencePolicy>(name: string): P;
  get<P extends ResiliencePolicy<any> = ResiliencePolicy>(nameOrKey: string | PolicyKey<P>): P {
    this.#assertOpen();
    const name = resolvePolicyKeyName(nameOrKey);
    const policy = this.#policies.get(name);
    if (!policy) {
      throw new ResiliencePolicyNotFoundError(name);
    }
    return policy as P;
  }

  /** 按名称或 `PolicyKey<P>` 获取已注册策略，不存在时返回 `undefined`。 */
  find<P extends ResiliencePolicy<any>>(key: PolicyKey<P>): P | undefined;
  find<P extends ResiliencePolicy<any> = ResiliencePolicy>(name: string): P | undefined;
  find<P extends ResiliencePolicy<any> = ResiliencePolicy>(
    nameOrKey: string | PolicyKey<P>,
  ): P | undefined {
    this.#assertOpen();
    return this.#policies.get(resolvePolicyKeyName(nameOrKey)) as P | undefined;
  }

  /** 按名称或 `PolicyKey` 移除已注册策略（可选同时销毁该策略）。 */
  async unregister(
    nameOrKey: string | PolicyKey<any>,
    options: { readonly dispose?: boolean } = {},
  ): Promise<boolean> {
    const name = resolvePolicyKeyName(nameOrKey);
    const policy = this.#policies.get(name);
    if (!policy) return false;
    this.#policies.delete(name);
    if (options.dispose && typeof policy.dispose === "function") {
      await policy.dispose();
    }
    return true;
  }

  /** 通过指定命名策略或 `PolicyKey<P>` 执行操作（自动保留 `FallbackPolicy` 的兜底返回联合类型）。 */
  execute<T, TExtraReturn = never>(
    key: PolicyKey<ResiliencePolicy<TExtraReturn>>,
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T | TExtraReturn>;
  execute<T>(
    name: string,
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T>;
  execute<T>(
    nameOrKey: string | PolicyKey<any>,
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    return this.get(resolvePolicyKeyName(nameOrKey)).execute(fn, options);
  }

  /** 便捷创建并自动绑定注册中心 `logger`/`eventBus`/`observers`/`clock` 的超时策略。 */
  timeout(options: number | TimeoutPolicyOptions): TimeoutPolicy {
    const raw = typeof options === "number" ? { timeoutMs: options } : options;
    return new TimeoutPolicy({ ...mergeRuntimeHooks(this.#hooks, raw), ...raw });
  }

  /** 便捷创建绑定注册中心 hooks 的重试策略。 */
  retry(options: RetryPolicyOptions = {}): RetryPolicy {
    return new RetryPolicy({ ...mergeRuntimeHooks(this.#hooks, options), ...options });
  }

  /** 便捷创建绑定注册中心 hooks 的熔断器策略。 */
  circuitBreaker(options: CircuitBreakerOptions = {}): CircuitBreakerPolicy {
    return new CircuitBreakerPolicy({ ...mergeRuntimeHooks(this.#hooks, options), ...options });
  }

  /** 便捷创建绑定注册中心 hooks 的舱壁策略。 */
  bulkhead(options: BulkheadPolicyOptions): BulkheadPolicy {
    return new BulkheadPolicy({ ...mergeRuntimeHooks(this.#hooks, options), ...options });
  }

  /** 便捷创建绑定注册中心 hooks 的限流策略。 */
  rateLimiter(options: RateLimiterOptions): RateLimiterPolicy {
    return new RateLimiterPolicy({ ...mergeRuntimeHooks(this.#hooks, options), ...options });
  }

  /** 便捷创建绑定注册中心 hooks 的降级策略。 */
  fallback<TFallback = unknown>(
    options:
      | ((error: unknown, context: ResilienceContext) => TFallback | Promise<TFallback>)
      | FallbackPolicyOptions<TFallback>,
  ): FallbackPolicy<TFallback> {
    const raw = typeof options === "function" ? { handler: options } : options;
    return new FallbackPolicy({ ...mergeRuntimeHooks(this.#hooks, raw), ...raw });
  }

  /** 便捷创建绑定注册中心 hooks 的对冲请求策略。 */
  hedge(options: HedgePolicyOptions): HedgePolicy {
    return new HedgePolicy({ ...mergeRuntimeHooks(this.#hooks, options), ...options });
  }

  /** 聚合所有已注册策略的只读诊断快照。 */
  snapshots(): Readonly<Record<string, ResiliencePolicySnapshot>> {
    const result: Record<string, ResiliencePolicySnapshot> = {};
    for (const [name, policy] of this.#policies) {
      result[name] = policy.snapshot
        ? policy.snapshot()
        : Object.freeze({ name: policy.name, kind: policy.kind });
    }
    return Object.freeze(result);
  }

  /** 内部挂载：将关联的清理回调纳入注册中心 `close()` 生命周期。 */
  [REGISTER_DISPOSABLE](cleanup: () => void | Promise<void>): void {
    if (this.#closed) return;
    this.#disposables.add(cleanup);
  }

  /** 幂等关闭并释放所有受管策略资源（清空排队等待者、关闭受管存储等）。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const entries = [...this.#policies.values()];
    const cleanups = [...this.#disposables.values()];
    this.#policies.clear();
    this.#disposables.clear();
    const errors: unknown[] = [];
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const policy of entries) {
      if (typeof policy.dispose === "function") {
        try {
          await policy.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to dispose one or more resilience policies.");
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ResilienceClosedError("ResilienceRegistry is closed.");
    }
  }
}

Object.defineProperty(ResilienceRegistry.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "resilience",
  enumerable: false,
});

/** 创建独立的 `ResilienceRegistry` 实例（不依赖容器也可独立使用）。 */
export function createResilienceRegistry(
  options: ResilienceRegistryOptions = {},
): ResilienceRegistry {
  return new ResilienceRegistry(options);
}
