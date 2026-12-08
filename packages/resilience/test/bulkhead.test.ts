import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunx/core";
import {
  bulkhead,
  BulkheadPolicy,
  RESILIENCE_ERROR_CODES,
  RESILIENCE_EVENTS,
  ResilienceClosedError,
  ResilienceConfigurationError,
} from "../index.ts";

describe("BulkheadPolicy", () => {
  test("limits concurrent executions and queues FIFO up to maxQueue", async () => {
    const bh = bulkhead({ name: "db-pool", maxConcurrent: 2, maxQueue: 2 });
    const order: string[] = [];
    const resolvers: Array<() => void> = [];

    const startTask = (id: string) =>
      bh.execute(
        () =>
          new Promise<string>((resolve) => {
            order.push(`start:${id}`);
            resolvers.push(() => {
              order.push(`end:${id}`);
              resolve(id);
            });
          }),
      );

    const p1 = startTask("1");
    const p2 = startTask("2");
    const p3 = startTask("3");
    const p4 = startTask("4");

    expect(bh.stats()).toEqual({
      active: 2,
      queued: 2,
      maxConcurrent: 2,
      maxQueue: 2,
      availableSlots: 0,
      availableQueue: 0,
    });

    // 第 5 个超出 maxConcurrent + maxQueue 立即拒绝
    await expect(bh.execute(() => "5")).rejects.toMatchObject({
      name: "BulkheadRejectedError",
      code: RESILIENCE_ERROR_CODES.BulkheadRejected,
      reason: "capacity",
    });

    resolvers[0]!();
    expect(await p1).toBe("1");
    resolvers[1]!();
    expect(await p2).toBe("2");
    await Bun.sleep(5);
    resolvers[2]!();
    resolvers[3]!();
    expect(await Promise.all([p3, p4])).toEqual(["3", "4"]);

    expect(order.slice(0, 2)).toEqual(["start:1", "start:2"]);
    expect(bh.stats().active).toBe(0);
    expect(bh.stats().queued).toBe(0);
    expect(bh.snapshot().kind).toBe("bulkhead");
  });

  test("supports queueTimeoutMs and AbortSignal cancellation while queued without leaking slots", async () => {
    const eventBus = createEventBus();
    const rejectedEvents: Array<{ reason: string }> = [];
    eventBus.on(RESILIENCE_EVENTS.BulkheadRejected, (e) => {
      rejectedEvents.push(e as { reason: string });
    });

    const bh = bulkhead({
      name: "queue-test",
      maxConcurrent: 1,
      maxQueue: 3,
      queueTimeoutMs: 25,
      eventBus,
    });

    let releaseHolder!: () => void;
    const holder = bh.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseHolder = () => resolve("holder");
        }),
    );

    // 排队中的任务被 AbortSignal 主动取消
    const ac = new AbortController();
    const abortedWaiter = bh.execute(() => "aborted", { signal: ac.signal });
    expect(bh.stats().queued).toBe(1);
    ac.abort(new Error("user cancelled"));
    await expect(abortedWaiter).rejects.toThrow("user cancelled");
    expect(bh.stats().queued).toBe(0);

    // 排队超时
    await expect(bh.execute(() => "timed-out")).rejects.toMatchObject({
      name: "BulkheadRejectedError",
      reason: "queue-timeout",
    });
    expect(rejectedEvents.some((e) => e.reason === "queue-timeout")).toBe(true);

    releaseHolder();
    expect(await holder).toBe("holder");
    expect(bh.stats().active).toBe(0);
  });

  test("dispose() rejects queued waiters and prevents subsequent executions", async () => {
    const bh = bulkhead({ name: "disposable", maxConcurrent: 1, maxQueue: 1 });
    let release!: () => void;
    const running = bh.execute(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve("done");
        }),
    );
    const queued = bh.execute(() => "waiting");

    bh.dispose();
    bh.dispose(); // 幂等

    await expect(queued).rejects.toMatchObject({
      name: "BulkheadRejectedError",
      reason: "disposed",
    });
    await expect(bh.execute(() => "after-dispose")).rejects.toBeInstanceOf(ResilienceClosedError);

    release();
    expect(await running).toBe("done");
  });

  test("validates configuration", () => {
    expect(() => new BulkheadPolicy(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => bulkhead({ maxConcurrent: 0 })).toThrow(ResilienceConfigurationError);
    expect(() => bulkhead({ maxConcurrent: 1, maxQueue: -1 })).toThrow(
      ResilienceConfigurationError,
    );
    expect(bulkhead({ maxConcurrent: 1 }).execute(null as never)).rejects.toThrow(
      ResilienceConfigurationError,
    );
  });
});
