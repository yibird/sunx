import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunxjs/core";
import {
  circuitBreaker,
  CircuitBreakerPolicy,
  CircuitOpenError,
  RESILIENCE_EVENTS,
  ResilienceConfigurationError,
  type ResilienceCircuitStateEvent,
} from "../index.ts";

describe("CircuitBreakerPolicy", () => {
  test("consecutive failures trip closed -> open -> half-open -> closed", async () => {
    let now = 1000;
    const transitions: ResilienceCircuitStateEvent[] = [];
    const eventBus = createEventBus();
    const emitted: string[] = [];
    for (const evt of [
      RESILIENCE_EVENTS.CircuitOpened,
      RESILIENCE_EVENTS.CircuitHalfOpened,
      RESILIENCE_EVENTS.CircuitClosed,
      RESILIENCE_EVENTS.CircuitRejected,
    ]) {
      eventBus.on(evt, () => {
        emitted.push(evt);
      });
    }

    const cb = circuitBreaker({
      name: "payment",
      failureThreshold: 2,
      openDuration: 500,
      halfOpenMaxCalls: 1,
      halfOpenSuccessThreshold: 2,
      clock: { now: () => now },
      eventBus,
      onStateChange: (e) => {
        transitions.push(e);
      },
    });

    expect(cb.state).toBe("closed");

    // 1 次失败未熔断
    await expect(
      cb.execute(() => {
        throw new Error("fail-1");
      }),
    ).rejects.toThrow("fail-1");
    expect(cb.state).toBe("closed");

    // 成功一次重置连续失败计数
    expect(await cb.execute(() => "ok")).toBe("ok");
    expect(cb.metrics().consecutiveFailures).toBe(0);

    // 连续 2 次失败触发熔断
    await expect(
      cb.execute(() => {
        throw new Error("fail-2");
      }),
    ).rejects.toThrow("fail-2");
    await expect(
      cb.execute(() => {
        throw new Error("fail-3");
      }),
    ).rejects.toThrow("fail-3");
    expect(cb.state).toBe("open");

    // open 状态立即快速失败，携带剩余 retryAfter
    now += 200;
    await expect(cb.execute(() => "blocked")).rejects.toMatchObject({
      name: "CircuitOpenError",
      state: "open",
      retryAfter: 300,
    });

    // 冷却期到达自动进入 half-open
    now += 300;
    expect(cb.state).toBe("half-open");

    // half-open 期间超过 halfOpenMaxCalls 的并发探测直接拒绝
    let releaseProbe!: () => void;
    const probe1 = cb.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseProbe = () => resolve("probe-1-ok");
        }),
    );
    await expect(cb.execute(() => "extra-probe")).rejects.toMatchObject({
      name: "CircuitOpenError",
      state: "half-open",
    });

    releaseProbe();
    expect(await probe1).toBe("probe-1-ok");
    // halfOpenSuccessThreshold=2，第 1 次成功后仍处于 half-open
    expect(cb.state).toBe("half-open");

    // 第 2 次探测成功后完全恢复 closed
    expect(await cb.execute(() => "probe-2-ok")).toBe("probe-2-ok");
    expect(cb.state).toBe("closed");
    expect(transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      "closed->open",
      "open->half-open",
      "half-open->closed",
    ]);
    expect(emitted).toContain(RESILIENCE_EVENTS.CircuitRejected);
  });

  test("half-open failure trips back to open immediately; non-tripping error preserves probe slot", async () => {
    let now = 5000;
    const cb = circuitBreaker({
      failureThreshold: 1,
      openDuration: 100,
      halfOpenMaxCalls: 1,
      clock: { now: () => now },
      shouldTrip: (err) => !(err instanceof TypeError),
    });

    await expect(
      cb.execute(() => {
        throw new Error("down");
      }),
    ).rejects.toThrow("down");
    expect(cb.state).toBe("open");

    now += 100;
    expect(cb.state).toBe("half-open");

    // TypeError 被 shouldTrip 忽略，不重新打开且释放探测槽位
    await expect(
      cb.execute(() => {
        throw new TypeError("client bug");
      }),
    ).rejects.toThrow("client bug");
    expect(cb.state).toBe("half-open");
    expect(cb.metrics().halfOpenInFlight).toBe(0);

    // 真实故障立即打回 open
    await expect(
      cb.execute(() => {
        throw new Error("still down");
      }),
    ).rejects.toThrow("still down");
    expect(cb.state).toBe("open");
  });

  test("sliding window failureRateThreshold and slowCallRateThreshold with minimumCalls", async () => {
    const now = 10_000;
    const cb = circuitBreaker({
      name: "rate-cb",
      failureRateThreshold: 0.5,
      window: 1000,
      bucketCount: 5,
      minimumCalls: 4,
      openDuration: 500,
      clock: { now: () => now },
      shouldTripResult: (res) => res === 500,
    });

    // 2 次成功 + 1 次失败 = 3 次（低于 minimumCalls=4，不熔断）
    expect(await cb.execute(() => 200)).toBe(200);
    expect(await cb.execute(() => 200)).toBe(200);
    expect(await cb.execute(() => 500)).toBe(500);
    expect(cb.state).toBe("closed");

    // 第 4 次失败 -> 2/4 = 50% 触发熔断
    expect(await cb.execute(() => 500)).toBe(500);
    expect(cb.state).toBe("open");
    expect(cb.snapshot().state).toBe("open");

    // 慢调用率熔断
    let slowNow = 20_000;
    const slowCb = circuitBreaker({
      slowCallDuration: 100,
      slowCallRateThreshold: 0.5,
      minimumCalls: 2,
      window: 1000,
      openDuration: 100,
      clock: { now: () => slowNow },
    });

    await slowCb.execute(() => {
      slowNow += 150;
      return "slow-1";
    });
    expect(slowCb.state).toBe("closed");
    await slowCb.execute(() => {
      slowNow += 150;
      return "slow-2";
    });
    expect(slowCb.state).toBe("open");

    // 半开状态慢调用也会打回 open
    slowNow += 100;
    expect(slowCb.state).toBe("half-open");
    await slowCb.execute(() => {
      slowNow += 150;
      return "still-slow";
    });
    expect(slowCb.state).toBe("open");
  });

  test("isolate() and reset() allow manual operator control", async () => {
    const cb = circuitBreaker({ name: "manual" });
    cb.isolate();
    cb.isolate(); // 幂等
    expect(cb.state).toBe("isolated");
    await expect(cb.execute(() => "no")).rejects.toBeInstanceOf(CircuitOpenError);

    cb.reset();
    expect(cb.state).toBe("closed");
    expect(await cb.execute(() => "yes")).toBe("yes");
  });

  test("validates configuration", async () => {
    expect(() => new CircuitBreakerPolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => circuitBreaker({ slowCallRateThreshold: 0.5 })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => circuitBreaker({ bucketCount: 101 })).toThrow(ResilienceConfigurationError);
    expect(() => circuitBreaker({ failureRateThreshold: 1.5 })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => circuitBreaker({ resetTimeout: 1000 } as never)).toThrow(/openDuration/);
    await expect(circuitBreaker().execute(null as never)).rejects.toThrow(
      ResilienceConfigurationError,
    );
  });
});
