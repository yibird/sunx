import { describe, expect, test } from "bun:test";
import { createEventBus, createLogger } from "@sunx/core";
import {
  RESILIENCE_ERROR_CODES,
  RESILIENCE_EVENTS,
  ResilienceConfigurationError,
  ResilienceTimeoutError,
  timeout,
  TimeoutPolicy,
  type ResilienceObservation,
} from "../index.ts";

describe("TimeoutPolicy", () => {
  test("resolves when operation finishes within timeoutMs", async () => {
    const observations: ResilienceObservation[] = [];
    const policy = timeout({
      name: "db-query",
      timeoutMs: 100,
      observer: {
        onObservation: (obs) => {
          observations.push(obs);
        },
      },
    });

    const result = await policy.execute(async (ctx) => {
      expect(ctx.signal.aborted).toBe(false);
      expect(ctx.policyName).toBe("db-query");
      expect(ctx.attempt).toBe(1);
      return "ok";
    });

    expect(result).toBe("ok");
    expect(policy.timeoutMs).toBe(100);
    expect(policy.strategy).toBe("aggressive");
    expect(policy.snapshot()).toEqual({
      name: "db-query",
      kind: "timeout",
      metrics: { timeoutMs: 100, strategy: "aggressive" },
    });
    expect(observations[0]?.outcome).toBe("success");
  });

  test("aggressive timeout rejects immediately, aborts child signal, and swallows late rejections", async () => {
    const eventBus = createEventBus();
    const events: unknown[] = [];
    eventBus.on(RESILIENCE_EVENTS.TimeoutOccurred, (payload) => {
      events.push(payload);
    });

    const notified: unknown[] = [];
    let observedAbort = false;
    let lateRejected = false;

    const policy = timeout({
      name: "upstream-call",
      timeoutMs: 15,
      eventBus,
      logger: createLogger({ level: "silent" }),
      onTimeout: (info) => {
        notified.push(info);
        throw new Error("callback boom should be isolated");
      },
    });

    await expect(
      policy.execute(
        (ctx) =>
          new Promise<string>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => {
              observedAbort = true;
            });
            setTimeout(() => {
              lateRejected = true;
              reject(new Error("late failure"));
            }, 35);
          }),
      ),
    ).rejects.toMatchObject({
      name: "ResilienceTimeoutError",
      code: RESILIENCE_ERROR_CODES.Timeout,
      timeoutMs: 15,
      policyName: "upstream-call",
    });

    expect(observedAbort).toBe(true);
    expect(notified.length).toBe(1);
    expect(events.length).toBe(1);

    // 等待孤立 promise 拒绝，确认不触发未处理拒绝崩溃
    await Bun.sleep(45);
    expect(lateRejected).toBe(true);
  });

  test("cooperative timeout aborts signal and waits for cleanup before throwing ResilienceTimeoutError", async () => {
    let cleanedUp = false;
    const policy = timeout({
      name: "tx-op",
      timeoutMs: 15,
      strategy: "cooperative",
    });

    await expect(
      policy.execute(async (ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            setTimeout(() => {
              cleanedUp = true;
              resolve();
            }, 15);
          });
        });
        return "too-late";
      }),
    ).rejects.toBeInstanceOf(ResilienceTimeoutError);

    expect(cleanedUp).toBe(true);

    // 协作模式下若处理器抛出非 timeoutError 的自定义错误，应包装为 ResilienceTimeoutError 并保留 cause
    const cause = new Error("rollback interrupted");
    try {
      await policy.execute(async (ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve());
        });
        throw cause;
      });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ResilienceTimeoutError);
      expect((error as ResilienceTimeoutError).cause).toBe(cause);
    }

    // 协作模式下正常成功与非超时错误透传
    expect(await policy.execute(() => 42)).toBe(42);
    await expect(
      policy.execute(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });

  test("propagates synchronous errors and caller AbortSignal", async () => {
    const policy = timeout(100);
    await expect(
      policy.execute(() => {
        throw new Error("sync failure");
      }),
    ).rejects.toThrow("sync failure");

    const preAborted = new AbortController();
    preAborted.abort(new Error("caller cancelled"));
    await expect(policy.execute(() => "never", { signal: preAborted.signal })).rejects.toThrow(
      "caller cancelled",
    );

    const live = new AbortController();
    let childAborted = false;
    const pending = policy.execute(
      (ctx) =>
        new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            childAborted = true;
            reject(ctx.signal.reason);
          });
        }),
      { signal: live.signal },
    );
    live.abort(new Error("live abort"));
    await expect(pending).rejects.toThrow("live abort");
    expect(childAborted).toBe(true);
  });

  test("validates configuration options", () => {
    expect(() => new TimeoutPolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => timeout(0)).toThrow(ResilienceConfigurationError);
    expect(() => timeout(-10)).toThrow(ResilienceConfigurationError);
    expect(() => timeout({ timeoutMs: 10, strategy: "invalid" as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => timeout({ timeoutMs: 10, onTimeout: "bad" as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(timeout(50).execute(null as never)).rejects.toThrow(ResilienceConfigurationError);
  });
});
