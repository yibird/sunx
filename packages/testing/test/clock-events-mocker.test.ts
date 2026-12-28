import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunxjs/core";
import { MemoryStore } from "@sunxjs/cache";
import { MemoryQueueDriver } from "@sunxjs/queue";
import {
  createAutoMock,
  createEventRecorder,
  createSpy,
  createTestClock,
  TestingAssertionError,
  TestingError,
} from "../index.ts";

describe("createTestClock()", () => {
  test("works with both @sunxjs/cache callable clock and @sunxjs/queue QueueClock", async () => {
    const clock = createTestClock(1_700_000_000_000);

    // @sunxjs/cache MemoryStore expects `() => number`
    const cache = new MemoryStore({ clock, sweepInterval: 0 });
    await cache.set("k", "v", { ttl: 1_000 });
    expect(await cache.get("k")).toBe("v");
    clock.advance(1_001);
    expect(await cache.get("k")).toBeUndefined();
    await cache.close();

    // @sunxjs/queue MemoryQueueDriver expects QueueClock
    const driver = new MemoryQueueDriver({ clock });
    const order: string[] = [];
    const h1 = clock.setTimeout(() => {
      order.push("t1");
      clock.setTimeout(() => order.push("nested"), 50);
    }, 100);
    const h2 = clock.setTimeout(() => order.push("cancelled"), 120);
    clock.clearTimeout(h2);
    expect(h1.unref()).toBe(h1);
    expect(clock.pendingTimers()).toBe(1);

    clock.advance(200);
    expect(order).toEqual(["t1", "nested"]);
    expect(clock.pendingTimers()).toBe(0);
    await driver.close();

    // Guards infinite self-rescheduling timers
    clock.setTimeout(function loop() {
      clock.setTimeout(loop, 1);
    }, 1);
    expect(() => clock.runAllTimers(20)).toThrow(TestingError);
    clock.reset();
    expect(clock.pendingTimers()).toBe(0);
  });

  test("binary min-heap ordering, setInterval/clearInterval, and async microtask flushing", async () => {
    const clock = createTestClock(0);
    const out: number[] = [];
    for (let i = 50; i >= 1; i--) {
      clock.setTimeout(() => out.push(i), i * 10);
    }
    clock.advance(500);
    expect(out).toEqual(Array.from({ length: 50 }, (_, idx) => idx + 1));

    // setInterval + clearInterval inside callback
    let ticks = 0;
    const interval = clock.setInterval(() => {
      ticks++;
      if (ticks === 3) clock.clearInterval(interval);
    }, 25);
    clock.advance(200);
    expect(ticks).toBe(3);
    expect(clock.pendingTimers()).toBe(0);

    // advanceAsync flushes microtasks between timer callbacks
    const steps: string[] = [];
    clock.setTimeout(() => {
      steps.push("t1");
      void Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => {
          steps.push("micro1");
          clock.setTimeout(() => steps.push("t2"), 10);
        });
    }, 10);
    await clock.advanceAsync(50);
    expect(steps).toEqual(["t1", "micro1", "t2"]);

    // runAllTimersAsync drains chained async timers
    const asyncSteps: string[] = [];
    clock.setTimeout(() => {
      asyncSteps.push("a1");
      void Promise.resolve().then(() => {
        clock.setTimeout(() => asyncSteps.push("a2"), 100);
      });
    }, 10);
    const ran = await clock.runAllTimersAsync();
    expect(ran).toBe(2);
    expect(asyncSteps).toEqual(["a1", "a2"]);
  });
});

describe("createEventRecorder()", () => {
  test("records events, supports waitFor(), expectEmitted(), and expectNotEmitted()", async () => {
    const recorder = createEventRecorder<{
      "order.created": { id: string };
      "order.failed": { reason: string };
    }>();

    recorder.bus.emit("order.created", { id: "o1" });
    await recorder.bus.emitAsync("order.created", { id: "o2" });

    expect(recorder.count()).toBe(2);
    expect(recorder.count("order.created")).toBe(2);
    expect(recorder.of("order.created")).toEqual([{ id: "o1" }, { id: "o2" }]);
    expect(recorder.last("order.created")).toEqual({ id: "o2" });
    expect(recorder.has("order.created")).toBe(true);
    expect(recorder.has("order.failed")).toBe(false);

    recorder.expectEmitted("order.created");
    recorder.expectEmitted("order.created", 2);
    recorder.expectEmitted("order.created", (p) => p.id === "o1");
    recorder.expectNotEmitted("order.failed");

    expect(() => recorder.expectEmitted("order.created", 1)).toThrow(TestingAssertionError);
    expect(() => recorder.expectNotEmitted("order.created")).toThrow(TestingAssertionError);

    const waiting = recorder.waitFor("order.failed", { timeout: 500 });
    queueMicrotask(() => recorder.bus.emit("order.failed", { reason: "timeout" }));
    expect(await waiting).toEqual({ reason: "timeout" });

    recorder.clear();
    expect(recorder.count()).toBe(0);
    expect(recorder.count("order.created")).toBe(0);
    expect(recorder.last("order.created")).toBeUndefined();

    // Pending waitFor waiters are cleaned up and rejected on clear() / dispose()
    const pendingClear = recorder.waitFor("order.failed", { timeout: 10_000 });
    recorder.clear();
    await expect(pendingClear).rejects.toThrow(TestingAssertionError);

    let listenerCalled = false;
    recorder.bus.on("order.created", () => {
      listenerCalled = true;
    });
    const pendingDispose = recorder.waitFor("order.created", { timeout: 10_000 });
    recorder.dispose();
    await expect(pendingDispose).rejects.toThrow(TestingAssertionError);
    recorder.bus.emit("order.created", { id: "after-dispose" });
    expect(listenerCalled).toBe(false);
  });

  test("taps an existing EventBus so direct bus.emit() is recorded and restored on dispose()", async () => {
    const existing = createEventBus<{ "demo.evt": { n: number } }>();
    const seen: number[] = [];
    existing.on("demo.evt", (p) => {
      seen.push(p.n);
    });

    const recorder = createEventRecorder(existing);
    existing.emit("demo.evt", { n: 1 });
    await existing.emitAsync("demo.evt", { n: 2 });
    recorder.bus.emit("demo.evt", { n: 3 });

    expect(recorder.count("demo.evt")).toBe(3);
    expect(recorder.of("demo.evt")).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(seen).toEqual([1, 2, 3]);

    recorder.dispose();
    existing.emit("demo.evt", { n: 4 });
    expect(recorder.count("demo.evt")).toBe(0);
    // Existing app listeners remain intact after recorder disposal
    expect(seen).toEqual([1, 2, 3, 4]);
  });
});

describe("createSpy() & createAutoMock()", () => {
  test("tracks calls/results/errors and keeps reserved lifecycle keys undefined", async () => {
    const spy = createSpy((x: number) => x * 2);
    expect(spy(3)).toBe(6);
    expect(spy.callCount).toBe(1);
    expect(spy.lastArgs).toEqual([3]);
    expect(spy.calls[0]?.result).toBe(6);

    spy.mockRejectedValue(new Error("boom"));
    await expect(spy(1)).rejects.toThrow("boom");

    spy.mockReset();
    expect(spy.callCount).toBe(0);
    expect(spy(4)).toBe(8);

    const mock = createAutoMock<{
      then?: unknown;
      onModuleInit?: unknown;
      onModuleDestroy?: unknown;
      dispose?: unknown;
      fixed: string;
      lookup(id: string): string;
    }>({ fixed: "ok" });

    expect(mock.fixed).toBe("ok");
    expect(mock.then).toBeUndefined();
    expect(mock.onModuleInit).toBeUndefined();
    expect(mock.onModuleDestroy).toBeUndefined();
    expect(mock.dispose).toBeUndefined();
    expect(mock.lookup).toBe(mock.lookup);

    // Reserved printing/matcher properties must not become spies
    const raw = mock as Record<string, unknown>;
    expect(raw.asymmetricMatch).toBeUndefined();
    expect(raw.nodeType).toBeUndefined();
    expect(raw.$$typeof).toBeUndefined();
    expect(raw.inspect).toBeUndefined();
    expect(String(mock)).toBe("[object Object]");
    expect(mock.valueOf()).toBe(mock);
    expect(mock.constructor).toBe(Object);
  });
});
