import { describe, expect, test } from "bun:test";
import { createApp, createEventBus, defineModule } from "@sunxjs/core";
import {
  hashScheduleLockKey,
  MemoryScheduleLock,
  PostgresAdvisoryScheduleLock,
  RedisScheduleLock,
  SCHEDULE_EVENTS,
  ScheduleModule,
  Scheduler,
  type PostgresAdvisoryConnection,
  type RedisLockClient,
  type ScheduleTaskContext,
} from "../index.ts";

function fakeContext(id = "job", signal = new AbortController().signal): ScheduleTaskContext {
  return {
    id,
    runId: "run-1",
    kind: "interval",
    source: { type: "dynamic" },
    scheduledAt: Date.now(),
    startedAt: Date.now(),
    signal,
  };
}

describe("schedule distributed locks", () => {
  test("validates constructor arguments eagerly", () => {
    expect(() => new MemoryScheduleLock({ ttlMs: 0 })).toThrow(RangeError);
    expect(() => new MemoryScheduleLock({ ttlMs: Number.NaN })).toThrow(RangeError);
    expect(() => new RedisScheduleLock({} as RedisLockClient)).toThrow(TypeError);
    const dummyRedis: RedisLockClient = { set: async () => "OK", eval: async () => 1 };
    expect(() => new RedisScheduleLock(dummyRedis, { ttlMs: -1 })).toThrow(RangeError);
    expect(() => new RedisScheduleLock(dummyRedis, { renewIntervalMs: -5 })).toThrow(RangeError);
    expect(() => new PostgresAdvisoryScheduleLock({})).toThrow(TypeError);
  });

  test("MemoryScheduleLock enforces TTL exclusivity and safe token release", async () => {
    const lock = new MemoryScheduleLock({ ttlMs: 60 });
    const ctx = fakeContext("sync");

    const lease1 = await lock.acquire("sync", ctx);
    expect(lease1).not.toBeNull();
    expect(await lock.acquire("sync", ctx)).toBeNull();

    // After expiry, a new owner acquires the lock; releasing lease1 must NOT delete lease2.
    await Bun.sleep(75);
    const lease2 = await lock.acquire("sync", ctx);
    expect(lease2).not.toBeNull();

    await lease1!.release();
    expect(await lock.acquire("sync", ctx)).toBeNull();

    await lease2!.release();
    const lease3 = await lock.acquire("sync", ctx);
    expect(lease3).not.toBeNull();
    await lease3!.release();
  });

  test("RedisScheduleLock acquires with NX PX, renews, stops renewal on lost lock/abort, and propagates errors", async () => {
    const store = new Map<string, string>();
    const calls: string[] = [];
    let renewReturn = 1;
    const client: RedisLockClient = {
      async set(key, value, ...args) {
        calls.push(`SET ${key} ${args.join(" ")}`);
        if (args.includes("NX") && store.has(key)) return null;
        store.set(key, value);
        return "OK";
      },
      async eval(script, keys, args) {
        const key = keys[0]!;
        const token = args[0]!;
        if (script.includes("DEL")) {
          calls.push(`DEL ${key}`);
          if (store.get(key) === token) {
            store.delete(key);
            return 1;
          }
          return 0;
        }
        if (script.includes("PEXPIRE")) {
          calls.push(`RENEW ${key}`);
          return store.get(key) === token ? renewReturn : 0;
        }
        return 0;
      },
    };

    const lock = new RedisScheduleLock(client, { keyPrefix: "t:", ttlMs: 80, renewIntervalMs: 25 });
    const ctx = fakeContext("billing");
    const l1 = await lock.acquire("billing", ctx);
    expect(l1).not.toBeNull();
    expect(await lock.acquire("billing", ctx)).toBeNull();

    await Bun.sleep(45);
    expect(calls.some((c) => c === "RENEW t:billing")).toBe(true);

    // Lost lock stops further renewals
    renewReturn = 0;
    const renewCountAtLoss = calls.filter((c) => c === "RENEW t:billing").length;
    await Bun.sleep(70);
    expect(calls.filter((c) => c === "RENEW t:billing").length).toBeLessThanOrEqual(
      renewCountAtLoss + 1,
    );

    await l1!.release();
    await l1!.release(); // idempotent
    expect(calls.filter((c) => c === "DEL t:billing").length).toBe(1);
    expect(store.size).toBe(0);

    // renewIntervalMs: 0 disables renewal timer
    calls.length = 0;
    const noRenew = new RedisScheduleLock(client, { ttlMs: 80, renewIntervalMs: 0 });
    const l2 = await noRenew.acquire("once-job", fakeContext("once-job"));
    await Bun.sleep(45);
    expect(calls.some((c) => c.startsWith("RENEW"))).toBe(false);
    await l2!.release();

    // Signal abort stops renewal
    calls.length = 0;
    renewReturn = 1;
    const ac = new AbortController();
    const l3 = await lock.acquire("abort-job", fakeContext("abort-job", ac.signal));
    ac.abort();
    await Bun.sleep(60);
    expect(calls.some((c) => c === "RENEW t:abort-job")).toBe(false);
    await l3!.release();

    // Client set() error propagates
    const failingRedis: RedisLockClient = {
      set: async () => {
        throw new Error("redis-down");
      },
      eval: async () => 1,
    };
    const failLock = new RedisScheduleLock(failingRedis);
    await expect(failLock.acquire("x", fakeContext("x"))).rejects.toThrow("redis-down");
  });

  test("PostgresAdvisoryScheduleLock hashes deterministically, uses connect() fallback, and releases connections on errors", async () => {
    const held = new Set<string>();
    const queries: string[] = [];
    let releasedConns = 0;
    const pool = {
      async connect(): Promise<PostgresAdvisoryConnection> {
        return {
          async query(sql, params = []) {
            queries.push(sql);
            const k = `${params[0]}:${params[1]}`;
            if (sql.includes("pg_try_advisory_lock")) {
              if (held.has(k)) return [{ locked: false }];
              held.add(k);
              return [{ locked: true }];
            }
            if (sql.includes("pg_advisory_unlock")) {
              held.delete(k);
              return [{ pg_advisory_unlock: true }];
            }
            return [];
          },
          release() {
            releasedConns++;
          },
        };
      },
    };

    expect(hashScheduleLockKey("job-a")).toEqual(hashScheduleLockKey("job-a"));
    expect(hashScheduleLockKey("job-a")).not.toEqual(hashScheduleLockKey("job-b"));

    const lock = new PostgresAdvisoryScheduleLock(pool);
    const ctx = fakeContext("cleanup");
    const l1 = await lock.acquire("cleanup", ctx);
    expect(l1).not.toBeNull();
    expect(await lock.acquire("cleanup", ctx)).toBeNull();
    expect(releasedConns).toBe(1); // failed acquire immediately releases conn

    await l1!.release();
    await l1!.release(); // idempotent
    expect(releasedConns).toBe(2);
    expect(held.size).toBe(0);
    expect(queries.filter((q) => q.includes("pg_advisory_unlock")).length).toBe(1);

    // Query failure during acquire still releases connection
    let errorReleased = 0;
    const errorAcquirePool = {
      async reserve(): Promise<PostgresAdvisoryConnection> {
        return {
          query: async () => {
            throw new Error("db-acquire-err");
          },
          release: () => {
            errorReleased++;
          },
        };
      },
    };
    await expect(
      new PostgresAdvisoryScheduleLock(errorAcquirePool).acquire("x", ctx),
    ).rejects.toThrow("db-acquire-err");
    expect(errorReleased).toBe(1);

    // Query failure during unlock still releases connection in finally
    let unlockReleased = 0;
    const errorUnlockPool = {
      async reserve(): Promise<PostgresAdvisoryConnection> {
        return {
          query: async (sql: string) => {
            if (sql.includes("pg_advisory_unlock")) throw new Error("db-unlock-err");
            return { rows: [{ locked: true }] };
          },
          release: () => {
            unlockReleased++;
          },
        };
      },
    };
    const ul = await new PostgresAdvisoryScheduleLock(errorUnlockPool).acquire("u", ctx);
    await expect(ul!.release()).rejects.toThrow("db-unlock-err");
    expect(unlockReleased).toBe(1);
  });

  test("two Scheduler instances sharing MemoryScheduleLock emit schedule.skipped with reason lock", async () => {
    const sharedLock = new MemoryScheduleLock({ ttlMs: 500 });
    let executions = 0;
    const skippedReasons: string[] = [];

    const createNode = async () => {
      const app = createApp(
        defineModule({
          name: "Node",
          imports: [ScheduleModule.forRoot({ autoStart: false, lock: sharedLock })],
        }),
      );
      await app.init();
      await app.start();
      app.events.on(SCHEDULE_EVENTS.ScheduleSkipped, (ev: unknown) => {
        const reason = (ev as { reason?: string } | undefined)?.reason;
        if (reason) skippedReasons.push(reason);
      });
      const scheduler = app.get(Scheduler);
      scheduler.add({ id: "shared-job", kind: "interval", milliseconds: 35 }, async () => {
        executions++;
        await Bun.sleep(60);
      });
      return { app, scheduler };
    };

    const n1 = await createNode();
    const n2 = await createNode();
    try {
      await Promise.all([n1.scheduler.trigger("shared-job"), n2.scheduler.trigger("shared-job")]);
      expect(executions).toBe(1);
      expect(skippedReasons).toContain("lock");
    } finally {
      await n1.app.close();
      await n2.app.close();
    }
  });

  test("M02: wrapper skip awaits async lease.release() before settling and preserves timeout behavior", async () => {
    // 1. Wrapper skips next() with async lease.release(): trigger() must wait for release before resolving.
    let held = false;
    let releaseStarted = false;
    let releaseFinished = false;
    let unblockRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      unblockRelease = resolve;
    });

    const lock = {
      async acquire() {
        if (held) return null;
        held = true;
        return {
          async release() {
            releaseStarted = true;
            await releaseGate;
            held = false;
            releaseFinished = true;
          },
        };
      },
    };

    const { createScheduler } = await import("../index.ts");
    const events = createEventBus();
    const scheduler = createScheduler({
      autoStart: false,
      keepAlive: false,
      events,
      wrapExecution: async (_ctx, _next) => {
        // Deliberately skip calling next()
        return undefined as never;
      },
    });
    scheduler.add(
      { id: "wrapped-locked", kind: "interval", milliseconds: 60_000, enabled: false, lock },
      () => {},
    );

    let triggerSettled = false;
    const runPromise = scheduler.trigger("wrapped-locked").then((res) => {
      triggerSettled = true;
      return res;
    });

    // Give microtasks time to enter lease.release()
    await Bun.sleep(15);
    expect(releaseStarted).toBe(true);
    expect(releaseFinished).toBe(false);
    expect(triggerSettled).toBe(false);

    unblockRelease();
    const result = await runPromise;
    expect(releaseFinished).toBe(true);
    expect(held).toBe(false);
    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("wrapper");

    // Immediate re-acquire succeeds because lease.release() completed before trigger() settled.
    const nextLease = await lock.acquire();
    expect(nextLease).not.toBeNull();
    held = false;

    // 2. Timeout behavior preserved when lease.release() hangs longer than task timeout.
    let unblockHangingRelease!: () => void;
    const hangingGate = new Promise<void>((resolve) => {
      unblockHangingRelease = resolve;
    });
    let skippedEventCount = 0;
    let timedOutEventCount = 0;
    events.on(SCHEDULE_EVENTS.ScheduleSkipped, () => {
      skippedEventCount++;
    });
    events.on(SCHEDULE_EVENTS.ScheduleTimedOut, () => {
      timedOutEventCount++;
    });
    scheduler.add(
      {
        id: "wrapped-timeout",
        kind: "interval",
        milliseconds: 60_000,
        enabled: false,
        timeout: 30,
        lock: {
          async acquire() {
            return {
              async release() {
                await hangingGate;
              },
            };
          },
        },
      },
      () => {},
    );

    const timedOutResult = await scheduler.trigger("wrapped-timeout");
    expect(timedOutResult.status).toBe("timed-out");
    expect(timedOutEventCount).toBe(1);

    // Unblock hanging release afterwards: must not emit duplicate skipped event or throw.
    unblockHangingRelease();
    await Bun.sleep(15);
    expect(skippedEventCount).toBe(0);

    await scheduler.dispose();
  });

  test("M02 review: releases lock exactly once and awaits physical completion on wrapper-reject-after-timeout/dispose and late acquire", async () => {
    const { createScheduler } = await import("../index.ts");
    const { createLogger } = await import("@sunxjs/core");
    const silentLogger = createLogger({ level: "silent" });

    // 1. Wrapper does NOT call next(), task times out, THEN wrapper rejects:
    //    task must run 0 times, lease.release() must run exactly once, and stop() must wait for release.
    {
      let taskRuns = 0;
      let releaseCalls = 0;
      let releaseDone = false;
      const rejectWrapper = Promise.withResolvers<void>();
      const releaseGate = Promise.withResolvers<void>();

      const scheduler = createScheduler({
        autoStart: false,
        keepAlive: false,
        logger: silentLogger,
        wrapExecution: async (_ctx, _next) => {
          await rejectWrapper.promise;
          throw new Error("late-wrapper-reject");
        },
      });
      scheduler.add(
        {
          id: "timeout-then-reject",
          kind: "interval",
          milliseconds: 60_000,
          enabled: false,
          timeout: 20,
          lock: {
            async acquire() {
              return {
                async release() {
                  releaseCalls++;
                  await releaseGate.promise;
                  releaseDone = true;
                },
              };
            },
          },
        },
        () => {
          taskRuns++;
        },
      );

      const res = await scheduler.trigger("timeout-then-reject");
      expect(res.status).toBe("timed-out");

      // Reject wrapper after timeout -> must enter releaseOnce() and hold physical completion until release resolves
      rejectWrapper.resolve();
      await Bun.sleep(15);
      expect(releaseCalls).toBe(1);
      expect(taskRuns).toBe(0);

      let stopSettled = false;
      const stopP = scheduler.stop({ timeout: 2_000 }).then(() => {
        stopSettled = true;
      });
      await Bun.sleep(15);
      expect(stopSettled).toBe(false);
      expect(releaseDone).toBe(false);

      releaseGate.resolve();
      await stopP;
      expect(stopSettled).toBe(true);
      expect(releaseDone).toBe(true);
      expect(releaseCalls).toBe(1);
      expect(taskRuns).toBe(0);
      await scheduler.dispose();
    }

    // 2. Wrapper does NOT call next(), scheduler.dispose() runs, THEN wrapper rejects:
    //    lease.release() must still run exactly once and task must never run.
    {
      let taskRuns = 0;
      let releaseCalls = 0;
      const rejectWrapper = Promise.withResolvers<void>();
      const scheduler = createScheduler({
        autoStart: false,
        keepAlive: false,
        logger: silentLogger,
        wrapExecution: async (_ctx, _next) => {
          await rejectWrapper.promise;
          throw new Error("reject-after-dispose");
        },
      });
      scheduler.add(
        {
          id: "dispose-then-reject",
          kind: "interval",
          milliseconds: 60_000,
          enabled: false,
          lock: {
            async acquire() {
              return {
                async release() {
                  releaseCalls++;
                },
              };
            },
          },
        },
        () => {
          taskRuns++;
        },
      );

      void scheduler.trigger("dispose-then-reject");
      await Bun.sleep(10);
      await scheduler.dispose();
      rejectWrapper.resolve();
      await Bun.sleep(15);
      expect(releaseCalls).toBe(1);
      expect(taskRuns).toBe(0);
    }

    // 3. Late lock.acquire() resolving after timeout: task runs 0 times, lease.release() runs once,
    //    and stop() waits for lease.release() before physical completion.
    {
      let taskRuns = 0;
      let releaseCalls = 0;
      let releaseDone = false;
      const acquireGate = Promise.withResolvers<void>();
      const releaseGate = Promise.withResolvers<void>();

      const scheduler = createScheduler({
        autoStart: false,
        keepAlive: false,
        logger: silentLogger,
      });
      scheduler.add(
        {
          id: "late-acquire",
          kind: "interval",
          milliseconds: 60_000,
          enabled: false,
          timeout: 20,
          lock: {
            async acquire() {
              await acquireGate.promise;
              return {
                async release() {
                  releaseCalls++;
                  await releaseGate.promise;
                  releaseDone = true;
                },
              };
            },
          },
        },
        () => {
          taskRuns++;
        },
      );

      const res = await scheduler.trigger("late-acquire");
      expect(res.status).toBe("timed-out");

      acquireGate.resolve();
      await Bun.sleep(15);
      expect(releaseCalls).toBe(1);
      expect(taskRuns).toBe(0);

      let stopSettled = false;
      const stopP = scheduler.stop({ timeout: 2_000 }).then(() => {
        stopSettled = true;
      });
      await Bun.sleep(15);
      expect(stopSettled).toBe(false);
      expect(releaseDone).toBe(false);

      releaseGate.resolve();
      await stopP;
      expect(stopSettled).toBe(true);
      expect(releaseDone).toBe(true);
      expect(releaseCalls).toBe(1);
      expect(taskRuns).toBe(0);
      await scheduler.dispose();
    }
  });
});
