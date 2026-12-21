---
title: 自定义策略与存储
---

# 自定义策略与存储

`@sunxjs/resilience` 将策略、限流存储、旁路观测与时钟都抽象为极简 TypeScript 接口。本文涵盖自定义 `ResiliencePolicy`、自定义 `RateLimitStore` 接口、旁路观测（`ResilienceObserver`）与确定性时钟（`ResilienceClock`）。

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

## 二、自定义 `RateLimitStore` 接口

只需实现 3 个核心方法（以及可选的 `close()`）即可接入 `rateLimiter()`（内置 Redis 存储参见 [Redis 限流](./redis-rate-limit)，契约校验参见 [契约测试](./testing)）：

```ts
export interface RateLimitStore {
  readonly name: string;
  consume(input: RateLimitConsumeInput): Promise<RateLimitDecision>;
  reset(key: string): Promise<void>;
  close?(): void | Promise<void>;
}
```

---

## 三、旁路观测（`ResilienceObserver`）与确定性时钟（`ResilienceClock`）

- **`ResilienceObserver`**：在 `ResilienceModule.forRoot({ observer })` 或单个策略选项中传入 `{ onObservation(obs) { ... } }`，将 `success` / `failure` / `timeout` / `retry` / `rejected` / `fallback` / `hedge` / `state-change` 指标上报至 Prometheus 或 OpenTelemetry；同步抛错与异步拒绝均自动隔离。
- **`ResilienceClock`**：向 `circuitBreaker`、`RetryBudget`、`MemoryRateLimitStore` 或 `RedisRateLimitStore` 注入 `{ now: () => fakeNow }`，实现 0ms 确定性时间窗口单元测试（详见 [契约测试](./testing)）。

---

## 相关文档

- [契约测试](./testing)
- [事件与错误](./events-and-errors)
- [Redis 限流](./redis-rate-limit)
- [HTTP 防护](./http-protection)
