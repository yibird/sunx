import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunxjs/core";
import {
  fallback,
  FallbackPolicy,
  hedge,
  HedgePolicy,
  RESILIENCE_EVENTS,
  ResilienceConfigurationError,
} from "../index.ts";

describe("FallbackPolicy", () => {
  test("returns primary result on success and invokes fallback handler on failure", async () => {
    const eventBus = createEventBus();
    const events: unknown[] = [];
    eventBus.on(RESILIENCE_EVENTS.FallbackTriggered, (e) => {
      events.push(e);
    });

    const notified: unknown[] = [];
    const policy = fallback({
      name: "recommend-fallback",
      handler: (err) => ({ items: [], degradedReason: (err as Error).message }),
      onFallback: (info) => {
        notified.push(info);
        throw new Error("isolated");
      },
      eventBus,
    });

    expect(await policy.execute(() => ({ items: ["a"] }))).toEqual({ items: ["a"] });
    expect(
      await policy.execute((): { items: string[]; degradedReason?: string } => {
        throw new Error("timeout");
      }),
    ).toEqual({ items: [], degradedReason: "timeout" });

    expect(events.length).toBe(1);
    expect(notified.length).toBe(1);
    expect(policy.snapshot()).toEqual({ name: "recommend-fallback", kind: "fallback" });
  });

  test("respects shouldFallback and caller AbortSignal", async () => {
    const selective = fallback({
      handler: () => "fallback",
      shouldFallback: (err) => (err as Error).message === "transient",
    });

    expect(
      await selective.execute((): string => {
        throw new Error("transient");
      }),
    ).toBe("fallback");
    await expect(
      selective.execute(() => {
        throw new Error("fatal");
      }),
    ).rejects.toThrow("fatal");

    // 调用方主动中止默认不吞掉
    const ac = new AbortController();
    const shorthand = fallback(() => "fallback");
    await expect(
      shorthand.execute(
        () => {
          ac.abort(new Error("cancelled"));
          throw new Error("aborted");
        },
        { signal: ac.signal },
      ),
    ).rejects.toThrow("aborted");

    expect(() => new FallbackPolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => new FallbackPolicy({ handler: null as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => fallback({ handler: () => 1, shouldFallback: "no" as never })).toThrow(
      ResilienceConfigurationError,
    );
    await expect(shorthand.execute(null as never)).rejects.toThrow(ResilienceConfigurationError);
  });
});

describe("HedgePolicy", () => {
  test("spawns backup attempt after delay, returns fastest winner, and aborts slower attempts", async () => {
    const eventBus = createEventBus();
    const spawned: unknown[] = [];
    eventBus.on(RESILIENCE_EVENTS.HedgeSpawned, (e) => {
      spawned.push(e);
    });

    let firstAborted = false;
    const onHedgeCalls: number[] = [];

    const policy = hedge({
      name: "read-replica",
      delay: 15,
      maxHedges: 1,
      eventBus,
      onHedge: (info) => {
        onHedgeCalls.push(info.hedgeIndex);
        throw new Error("isolated");
      },
    });

    const value = await policy.execute(async (ctx) => {
      if (ctx.attempt === 1) {
        return new Promise<string>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            firstAborted = true;
          });
          setTimeout(() => resolve("slow-primary"), 120);
        });
      }
      return "fast-hedge";
    });

    expect(value).toBe("fast-hedge");
    expect(firstAborted).toBe(true);
    expect(onHedgeCalls).toEqual([1]);
    expect(spawned.length).toBe(1);
    expect(policy.snapshot()).toEqual({
      name: "read-replica",
      kind: "hedge",
      metrics: { delay: 15, maxHedges: 1 },
    });
  });

  test("triggers immediate hedge on early failure and rejects if all attempts fail", async () => {
    const policy = hedge({ delay: 200, maxHedges: 2 });

    let calls = 0;
    const ok = await policy.execute(async (ctx) => {
      calls += 1;
      if (ctx.attempt === 1) throw new Error("primary failed fast");
      return `attempt-${ctx.attempt}`;
    });
    expect(ok).toBe("attempt-2");
    expect(calls).toBe(2);

    // 全部失败时抛出错误
    let failCount = 0;
    await expect(
      policy.execute(async () => {
        failCount += 1;
        throw new Error(`fail-${failCount}`);
      }),
    ).rejects.toThrow("fail-3");
    expect(failCount).toBe(3);

    // 父信号取消立即终止全部尝试
    const ac = new AbortController();
    const pending = policy.execute(
      (ctx) =>
        new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
        }),
      { signal: ac.signal },
    );
    ac.abort(new Error("parent abort"));
    await expect(pending).rejects.toThrow("parent abort");

    expect(() => new HedgePolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => hedge({ delay: -1 })).toThrow(ResilienceConfigurationError);
    expect(() => hedge({ delay: 10, maxHedges: 0 })).toThrow(ResilienceConfigurationError);
    expect(() => fallback({ value: () => "x" } as never)).toThrow(/received "value"/);
    await expect(policy.execute(null as never)).rejects.toThrow(ResilienceConfigurationError);
  });
});
