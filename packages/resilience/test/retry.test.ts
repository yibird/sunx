import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunxjs/core";
import {
  BulkheadRejectedError,
  calculateRetryDelay,
  CircuitOpenError,
  RateLimitExceededError,
  RESILIENCE_EVENTS,
  ResilienceConfigurationError,
  ResilienceTimeoutError,
  retry,
  RetryBudget,
  RetryPolicy,
} from "../index.ts";

describe("calculateRetryDelay", () => {
  test("computes fixed, linear, exponential backoff with none/equal/full/decorrelated jitter", () => {
    expect(
      calculateRetryDelay({
        attempt: 3,
        backoff: "fixed",
        baseDelayMs: 100,
        maxDelayMs: 1000,
        factor: 2,
        jitter: "none",
      }),
    ).toBe(100);

    expect(
      calculateRetryDelay({
        attempt: 3,
        backoff: "linear",
        baseDelayMs: 100,
        maxDelayMs: 1000,
        factor: 2,
        jitter: "none",
      }),
    ).toBe(300);

    expect(
      calculateRetryDelay({
        attempt: 4,
        backoff: "exponential",
        baseDelayMs: 100,
        maxDelayMs: 500,
        factor: 2,
        jitter: "none",
      }),
    ).toBe(500);

    expect(
      calculateRetryDelay({
        attempt: 1,
        backoff: "fixed",
        baseDelayMs: 100,
        maxDelayMs: 1000,
        factor: 2,
        jitter: "full",
        random: () => 0.5,
      }),
    ).toBe(50);

    expect(
      calculateRetryDelay({
        attempt: 1,
        backoff: "fixed",
        baseDelayMs: 100,
        maxDelayMs: 1000,
        factor: 2,
        jitter: "equal",
        random: () => 0.5,
      }),
    ).toBe(75);

    expect(
      calculateRetryDelay({
        attempt: 2,
        backoff: "exponential",
        baseDelayMs: 100,
        maxDelayMs: 1000,
        factor: 2,
        jitter: "decorrelated",
        previousDelayMs: 200,
        random: () => 0.5,
      }),
    ).toBe(350);
  });
});

describe("RetryBudget", () => {
  test("enforces retry ratio and minRetriesPerSecond floor with sliding buckets", () => {
    let now = 10_000;
    const budget = new RetryBudget({
      ttlMs: 1000,
      retryRatio: 0.2,
      minRetriesPerSecond: 1,
      bucketCount: 5,
      clock: { now: () => now },
    });

    // 10 个请求 * 0.2 = 允许 2 次重试
    for (let i = 0; i < 10; i++) budget.recordRequest();
    expect(budget.stats().maxRetriesAllowed).toBe(2);
    expect(budget.tryAcquireRetry()).toBe(true);
    expect(budget.tryAcquireRetry()).toBe(true);
    expect(budget.tryAcquireRetry()).toBe(false);
    expect(budget.stats().remainingRetries).toBe(0);

    // 窗口过期后恢复兜底额度 1
    now += 1500;
    expect(budget.stats().requests).toBe(0);
    expect(budget.tryAcquireRetry()).toBe(true);
    expect(budget.tryAcquireRetry()).toBe(false);

    budget.reset();
    expect(budget.stats().retries).toBe(0);

    expect(() => new RetryBudget(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => new RetryBudget({ bucketCount: 61 })).toThrow(ResilienceConfigurationError);
  });
});

describe("RetryPolicy", () => {
  test("retries transient errors and inner ResilienceTimeoutError until success", async () => {
    const eventBus = createEventBus();
    const attempted: unknown[] = [];
    eventBus.on(RESILIENCE_EVENTS.RetryAttempted, (p) => {
      attempted.push(p);
    });

    let calls = 0;
    const onRetryCalls: number[] = [];
    const policy = retry({
      name: "fetch-user",
      maxAttempts: 3,
      baseDelayMs: 1,
      jitter: "none",
      eventBus,
      onRetry: (info) => {
        onRetryCalls.push(info.attempt);
        throw new Error("isolated");
      },
    });

    const value = await policy.execute(async (ctx) => {
      calls += 1;
      expect(ctx.attempt).toBe(calls);
      if (calls === 1) throw new Error("ECONNRESET");
      if (calls === 2) throw new ResilienceTimeoutError(10, "inner");
      return "recovered";
    });

    expect(value).toBe("recovered");
    expect(calls).toBe(3);
    expect(onRetryCalls).toEqual([1, 2]);
    expect(attempted.length).toBe(2);
  });

  test("does not retry non-retryable resilience errors or caller abort", async () => {
    const policy = retry({ maxAttempts: 4, baseDelayMs: 1, jitter: "none" });
    const nonRetryable = [
      new CircuitOpenError({ state: "open", retryAfterMs: 100, policyName: "cb" }),
      new BulkheadRejectedError({ maxConcurrent: 1, maxQueue: 0, policyName: "bh" }),
      new RateLimitExceededError({
        limit: 1,
        remaining: 0,
        resetAt: Date.now() + 100,
        retryAfterMs: 100,
        key: "k",
        policyName: "rl",
      }),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    ];

    for (const err of nonRetryable) {
      let calls = 0;
      await expect(
        policy.execute(() => {
          calls += 1;
          throw err;
        }),
      ).rejects.toBe(err);
      expect(calls).toBe(1);
    }

    // 退避等待期间收到 AbortSignal 立即中断
    const ac = new AbortController();
    const slowRetry = retry({ maxAttempts: 3, baseDelayMs: 500, jitter: "none" });
    const pending = slowRetry.execute(
      () => {
        setTimeout(() => ac.abort(new Error("stop waiting")), 10);
        throw new Error("transient");
      },
      { signal: ac.signal },
    );
    await expect(pending).rejects.toThrow("stop waiting");
  });

  test("supports shouldRetryResult, retryAfter hints, and RetryBudget exhaustion", async () => {
    const eventBus = createEventBus();
    const exhausted: Array<{ budgetDenied: boolean }> = [];
    eventBus.on(RESILIENCE_EVENTS.RetryExhausted, (p) => {
      exhausted.push(p as { budgetDenied: boolean });
    });

    let calls = 0;
    const delays: number[] = [];
    const policy = retry({
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 50,
      jitter: "none",
      shouldRetryResult: (res) => (res as { status: number }).status === 503,
      retryAfter: () => 5,
      onRetry: (info) => {
        delays.push(info.delayMs);
      },
    });

    const res = await policy.execute(() => {
      calls += 1;
      return calls < 3 ? { status: 503 } : { status: 200 };
    });
    expect(res).toEqual({ status: 200 });
    expect(delays).toEqual([5, 5]);

    // RetryBudget 耗尽后阻止继续重试
    const budget = new RetryBudget({ ttlMs: 1000, retryRatio: 0.1, minRetriesPerSecond: 0 });
    const budgeted = retry({
      name: "budgeted",
      maxAttempts: 3,
      baseDelayMs: 1,
      jitter: "none",
      budget,
      eventBus,
    });
    let attempts = 0;
    await expect(
      budgeted.execute(() => {
        attempts += 1;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(attempts).toBe(1);
    expect(exhausted[0]?.budgetDenied).toBe(true);
    expect(budgeted.snapshot().metrics).toHaveProperty("budget");

    // 结果重试时预算耗尽返回最后结果
    const resultBudgeted = retry({
      maxAttempts: 3,
      baseDelayMs: 1,
      budget,
      shouldRetryResult: () => true,
    });
    expect(await resultBudgeted.execute(() => "stale-503")).toBe("stale-503");
  });

  test("validates configuration", async () => {
    expect(() => new RetryPolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => retry({ maxAttempts: 0 })).toThrow(ResilienceConfigurationError);
    expect(() => retry({ backoff: "cubic" as never })).toThrow(ResilienceConfigurationError);
    expect(() => retry({ jitter: "random" as never })).toThrow(ResilienceConfigurationError);
    await expect(retry().execute(null as never)).rejects.toThrow(ResilienceConfigurationError);
  });
});
