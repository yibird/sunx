---
title: 自定义扩展、事件、错误与契约测试
---

# 自定义扩展、事件、错误与契约测试

`@sunxjs/resilience` 将策略、限流存储、旁路观测与时钟都抽象为极简 TypeScript 接口。本章涵盖自定义 `ResiliencePolicy`、自定义 `RateLimitStore`（含 `bun:sqlite` 与契约测试），以及全部错误类与 Core `EventBus` 事件参考。

---

## 一、自定义 `ResiliencePolicy`（慢调用告警策略）

任意对象只要实现 `ResiliencePolicy`（`name`、`kind`、`execute()`，可选 `snapshot()` 与 `dispose()`），即可无缝组合进 `pipeline()`、`compose()` 与 `ResilienceRegistry`。

:::tip 关于 `kind` 类型约束

`ResiliencePolicyKind` 是联合字面量类型（`"timeout" | "retry" | "circuit-breaker" | "bulkhead" | "rate-limiter" | "fallback" | "hedge" | "pipeline"`）。编写自定义包装/观测类策略时，声明 `readonly kind = "pipeline" as const` 即可通过严格 TypeScript 校验。

:::

```ts
import {
  pipeline,
  retry,
  timeout,
  type ExecuteOptions,
  type ResilienceContext,
  type ResiliencePolicy,
  type ResiliencePolicySnapshot,
} from "@sunxjs/resilience";

export interface SlowCallAlertOptions {
  readonly name?: string;
  readonly thresholdMs: number;
  readonly onSlowCall: (info: {
    readonly policy: string;
    readonly durationMs: number;
    readonly attempt: number;
  }) => void;
}

export class SlowCallAlertPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "pipeline" as const;

  readonly #thresholdMs: number;
  readonly #onSlowCall: SlowCallAlertOptions["onSlowCall"];
  #totalCalls = 0;
  #slowCalls = 0;
  #maxDurationMs = 0;

  constructor(options: SlowCallAlertOptions) {
    this.name = options.name ?? "slow-call-alert";
    this.#thresholdMs = options.thresholdMs;
    this.#onSlowCall = options.onSlowCall;
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    const startedAt = performance.now();
    const context: ResilienceContext = Object.freeze({
      signal: options?.signal ?? new AbortController().signal,
      attempt: 1,
      policyName: this.name,
    });

    try {
      return await fn(context);
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      this.#totalCalls += 1;
      if (durationMs > this.#maxDurationMs) this.#maxDurationMs = durationMs;
      if (durationMs >= this.#thresholdMs) {
        this.#slowCalls += 1;
        try {
          this.#onSlowCall({ policy: this.name, durationMs, attempt: context.attempt });
        } catch {
          // 隔离旁路回调异常，绝不影响主业务结果
        }
      }
    }
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        thresholdMs: this.#thresholdMs,
        totalCalls: this.#totalCalls,
        slowCalls: this.#slowCalls,
        maxDurationMs: this.#maxDurationMs,
      }),
    });
  }
}

// 无缝组合进标准管线
const catalogPipeline = pipeline("catalog-api")
  .use(
    retry({ maxAttempts: 2, baseDelayMs: 20 }),
    new SlowCallAlertPolicy({
      name: "catalog-sla-watch",
      thresholdMs: 50,
      onSlowCall: ({ policy, durationMs }) => console.warn(`[SLA] ${policy} slow: ${durationMs}ms`),
    }),
    timeout(500),
  )
  .build();
```

---

## 二、自定义 `RateLimitStore` 与契约测试（`@sunxjs/resilience/testing`）

只需实现 3 个方法即可接入 `rateLimiter()`：

```ts
export interface RateLimitStore {
  readonly name: string;
  consume(input: RateLimitConsumeInput): Promise<RateLimitDecision>;
  reset(key: string): Promise<void>;
  close?(): void | Promise<void>;
}
```

写完自定义 Store 后，使用 `@sunxjs/resilience/testing` 导出的 `verifyRateLimitStoreContract()` 一行跑通滑动窗口、令牌桶、Key 隔离、`cost > 1`、`reset()` 与幂等 `close()` 全套契约测试：

```ts
import { verifyRateLimitStoreContract } from "@sunxjs/resilience/testing";
import { SqliteRateLimitStore } from "./sqlite-rate-limit-store.ts";

verifyRateLimitStoreContract("SqliteRateLimitStore", (clock) => ({
  store: new SqliteRateLimitStore({ filename: ":memory:", clock }),
  // verifyRateLimitStoreContract 内部会自动推进传入的虚拟 clock
  advance() {},
}));
```

### 旁路观测（`ResilienceObserver`）与确定性时钟（`ResilienceClock`）

- **`ResilienceObserver`**：在 `ResilienceModule.forRoot({ observer })` 或单个策略选项中传入 `{ onObservation(obs) { ... } }`，采集 `success` / `failure` / `timeout` / `retry` / `rejected` / `fallback` / `hedge` / `state-change` 指标；同步抛错与异步拒绝均自动隔离。
- **`ResilienceClock`**：向 `circuitBreaker`、`RetryBudget`、`MemoryRateLimitStore` 或 `RedisRateLimitStore` 注入 `{ now: () => fakeNow }`，实现 0ms 确定性时间窗口单元测试。

---

## 三、错误体系参考（`ResilienceError`）

| 错误类 | 关键附加属性 | 说明 |
|---|---|---|
| `ResilienceError` | `cause?` | `@sunxjs/resilience` 错误基类 |
| `ResilienceConfigurationError` | — | 策略、管线、注册中心或模块选项非法 |
| `ResilienceTimeoutError` | `timeoutMs`、`policyName` | 单次执行超过 `timeoutMs` |
| `BulkheadRejectedError` | `maxConcurrent`、`maxQueue`、`policyName`、`reason` | 并发/队列满额（`"capacity"`）、排队超时（`"queue-timeout"`）或已销毁（`"disposed"`） |
| `CircuitOpenError` | `state`、`retryAfterMs`、`policyName` | 熔断器处于 `"open"` / `"isolated"` 或 `"half-open"` 探针并发满额 |
| `RateLimitExceededError` | `limit`、`remaining`、`resetAt`、`retryAfterMs`、`key`、`policyName` | 超出限流配额 |
| `ResiliencePolicyNotFoundError` | `policyName` | `ResilienceRegistry.get(name)` 未找到指定策略 |
| `ResilienceClosedError` | — | 对已关闭的注册中心、策略或限流存储调用操作 |
| `ResilienceStoreError` | `store`、`operation` | 底层限流存储（如 Redis）执行失败 |

---

## 四、Core `EventBus` 事件参考（`RESILIENCE_EVENTS`）

通过 `ResilienceModule` 注册或手动传入 `eventBus` 后，所有关键动作都会发布强类型 Core 事件（完整类型映射为 `ResilienceEventPayloadMap`）：

| 常量键 | 事件名 | 负载字段 |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | `policy`、`timeoutMs`、`durationMs`、`strategy` |
| `RetryAttempted` | `resilience.retry.attempted` | `policy`、`attempt`、`maxAttempts`、`delayMs`、`reason`（`"error" \| "result"`） |
| `RetryExhausted` | `resilience.retry.exhausted` | `policy`、`attempts`、`budgetDenied` |
| `CircuitOpened` | `resilience.circuit.opened` | `policy`、`from`、`to`、`failureRate?`、`totalCalls?`、`openDurationMs?` |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | `policy`、`from`、`to` |
| `CircuitClosed` | `resilience.circuit.closed` | `policy`、`from`、`to` |
| `CircuitIsolated` | `resilience.circuit.isolated` | `policy`、`from`、`to` |
| `CircuitRejected` | `resilience.circuit.rejected` | `policy`、`state`、`retryAfterMs` |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | `policy`、`active`、`queued`、`maxConcurrent`、`maxQueue`、`reason` |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | `policy`、`key`、`limit`、`remaining`、`retryAfterMs`、`resetAt` |
| `FallbackTriggered` | `resilience.fallback.triggered` | `policy`、`durationMs` |
| `HedgeSpawned` | `resilience.hedge.spawned` | `policy`、`hedgeIndex`、`delayMs` |
