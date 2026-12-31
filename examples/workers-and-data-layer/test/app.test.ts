import { describe, expect, test } from "bun:test";
import {
  BulkheadRejectedError,
  CircuitOpenError,
  RateLimitExceededError,
} from "@sunxjs/resilience";
import { createEventRecorder } from "@sunxjs/testing";
import {
  bulkhead,
  circuitBreaker,
  createCache,
  createWorkerSystem,
  hedge,
  MemoryStore,
  rateLimiter,
  runFourOrmMatrix,
} from "../src/index.ts";

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

describe("workers-and-data-layer (Queue retry/DLQ/replay/timeout/scoped-DI, Schedule, Cache stampede, Resilience matrix, 4-ORM matrix)", () => {
  test("executes queue retries, UnrecoverableJobError -> DLQ -> replay, timeout abort, scoped DI disposal, and schedule lock", async () => {
    const sys = await createWorkerSystem();
    const recorder = createEventRecorder();
    const off = sys.events.on("billing.charged", (p) => {
      recorder.bus.emit("billing.charged", p);
    });

    try {
      const billing = sys.queues.queue<{ readonly orderId?: string }>("billing");

      // 1. Retries 3 times then succeeds, sends email, emits event, and disposes scoped DI per attempt
      await billing.enqueue("flaky-charge", { orderId: "ORD-900" });
      await waitFor(() => sys.emailTransport.outbox.length === 1);
      expect(sys.stats().retryAttempts).toEqual([1, 2, 3]);
      expect(recorder.of("billing.charged").length).toBe(1);

      // 2. UnrecoverableJobError goes straight to DLQ on attempt 1, then replay succeeds once fixed
      const badJob = await billing.enqueue("bad-card", {});
      await waitFor(() => sys.stats().unrecoverableHits === 1);
      await Bun.sleep(40);
      const dlq = await billing.listDeadLetters();
      expect(dlq.some((d) => d.id === badJob.id)).toBe(true);
      expect(sys.stats().unrecoverableHits).toBe(1);

      sys.allowReplaySuccess();
      expect(await billing.replayDeadLetter(badJob.id)).toBe(true);
      await waitFor(() => sys.stats().replayedRun === 1);

      // 3. Timeout cooperative cancellation via AbortSignal
      await billing.enqueue("slow-sync", {}, { maxAttempts: 1, timeout: 40 });
      await waitFor(() => sys.stats().timeoutAborted);
      await Bun.sleep(30);

      // Scoped DI instances must be fully disposed after jobs settle
      const st = sys.stats();
      expect(st.scopedCreated).toBeGreaterThanOrEqual(5);
      expect(st.scopedDisposed).toBe(st.scopedCreated);

      // 4. Schedule trigger & distributed lock contention
      await sys.scheduler.trigger("nightly-reconcile");
      expect(sys.stats().scheduleRuns).toEqual(["reconcile"]);
    } finally {
      off();
      await sys.app.close();
    }
  });

  test("defends against 50-way cache stampede via singleflight and verifies CircuitBreaker, Bulkhead, Hedge, and RateLimiter", async () => {
    // 1. 50-way concurrent cold cache stampede -> loader executes EXACTLY once
    const cache = await createCache({
      local: { defaultTtl: 5_000 },
      remote: { store: new MemoryStore() },
      singleflight: { enabled: true },
    });
    let loaderCalls = 0;
    try {
      const results = await Promise.all(
        Array.from({ length: 50 }, () =>
          cache.getOrSet("hot:dashboard", async () => {
            loaderCalls += 1;
            await Bun.sleep(25);
            return { revenue: 99_500, loadSeq: loaderCalls };
          }),
        ),
      );
      expect(loaderCalls).toBe(1);
      expect(results.every((r) => r.revenue === 99_500 && r.loadSeq === 1)).toBe(true);
    } finally {
      await cache.close();
    }

    // 2. CircuitBreaker: closed -> open -> half-open -> closed
    const cb = circuitBreaker({ failureThreshold: 2, openDuration: 40 });
    await expect(cb.execute(() => Promise.reject(new Error("e1")))).rejects.toThrow("e1");
    await expect(cb.execute(() => Promise.reject(new Error("e2")))).rejects.toThrow("e2");
    await expect(cb.execute(() => "blocked")).rejects.toBeInstanceOf(CircuitOpenError);
    await Bun.sleep(50);
    expect(await cb.execute(() => "recovered")).toBe("recovered");

    // 3. Bulkhead: maxConcurrent=2, maxQueue=1 -> 4th concurrent call rejected
    const bh = bulkhead({ maxConcurrent: 2, maxQueue: 1 });
    const tasks = [
      bh.execute(() => Bun.sleep(40).then(() => 1)),
      bh.execute(() => Bun.sleep(40).then(() => 2)),
      bh.execute(() => Bun.sleep(40).then(() => 3)),
      bh.execute(() => Bun.sleep(40).then(() => 4)),
    ];
    const settled = await Promise.allSettled(tasks);
    expect(settled.filter((s) => s.status === "fulfilled").length).toBe(3);
    const rejected = settled.find((s) => s.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(
      BulkheadRejectedError,
    );

    // 4. Hedge: slow primary (120ms) beaten by fast hedge (5ms)
    const hg = hedge({ delay: 15, maxHedges: 1 });
    const t0 = performance.now();
    const hedgedVal = await hg.execute(async ({ attempt }) => {
      if (attempt === 1) {
        await Bun.sleep(120);
        return "slow-primary";
      }
      await Bun.sleep(5);
      return "fast-hedge";
    });
    expect(hedgedVal).toBe("fast-hedge");
    expect(performance.now() - t0).toBeLessThan(100);

    // 5. RateLimiter: 3/sec allows 3, rejects 4th
    const rl = rateLimiter({ limit: 3, window: 1000 });
    expect(await rl.execute(() => 1, { key: "tenant-1" })).toBe(1);
    expect(await rl.execute(() => 2, { key: "tenant-1" })).toBe(2);
    expect(await rl.execute(() => 3, { key: "tenant-1" })).toBe(3);
    await expect(rl.execute(() => 4, { key: "tenant-1" })).rejects.toBeInstanceOf(
      RateLimitExceededError,
    );
  });

  test("runs 4-ORM comparison matrix (@sunxjs/sql, drizzle, prisma, typeorm) with inserts, filtered queries, and tx rollback", async () => {
    const matrix = await runFourOrmMatrix(40);
    expect(matrix.sql?.count).toBe(20);
    expect(matrix.sql?.rolledBack).toBe(true);
    expect(matrix.drizzle?.count).toBe(20);
    expect(matrix.drizzle?.rolledBack).toBe(true);
    expect(matrix.prisma?.count).toBe(20);
    expect(matrix.typeorm?.count).toBe(20);
    expect(matrix.typeorm?.rolledBack).toBe(true);
  });
});
