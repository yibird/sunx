import { expect, test } from "bun:test";
import {
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
  type DriverJobEnvelope,
} from "../index.ts";
import {
  ACK_JOB_LUA,
  PROMOTE_DELAYED_LUA,
  RedisQueueDriver,
  START_JOB_LUA,
} from "../src/drivers/redis/index.ts";
import { FakeQueueClock, FakeRedisQueueClient, flushMicrotasks } from "./helpers.ts";

function makeJob(queue: string, overrides: Partial<DriverJobEnvelope> = {}): DriverJobEnvelope {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    queue,
    name: overrides.name ?? "redis-job",
    payload: overrides.payload ?? JSON.stringify({ hello: "redis" }),
    headers: overrides.headers ?? { "x-app": "sunx" },
    attempt: overrides.attempt ?? 0,
    maxAttempts: overrides.maxAttempts ?? 3,
    delay: overrides.delay ?? 0,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    ...(overrides.priority === undefined ? {} : { priority: overrides.priority }),
    ...(overrides.deduplicationKey === undefined
      ? {}
      : { deduplicationKey: overrides.deduplicationKey }),
    ...(overrides.deduplicationTtl === undefined
      ? {}
      : { deduplicationTtl: overrides.deduplicationTtl }),
    ...(overrides.backoff === undefined ? {} : { backoff: overrides.backoff }),
    ...(overrides.timeout === undefined ? {} : { timeout: overrides.timeout }),
  };
}

test("RedisQueueDriver validates options and exposes honest capabilities", () => {
  expect(() => new RedisQueueDriver(null as never)).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ keyPrefix: "bad prefix" })).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ consumerGroup: "" })).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ pollInterval: 0 })).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ removeOnComplete: "yes" as never })).toThrow(
    QueueConfigurationError,
  );
  expect(() => new RedisQueueDriver({ maxCompletedJobs: 0 })).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ completedJobTtl: -1 })).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ maxDeadLetters: 0 })).toThrow(QueueConfigurationError);
  expect(() => new RedisQueueDriver({ client: {} as never })).toThrow(QueueConfigurationError);
  expect(PROMOTE_DELAYED_LUA).toContain("ZRANGEBYSCORE");
  expect(START_JOB_LUA).toContain("cjson.decode");
  expect(ACK_JOB_LUA).toContain("ZRANGEBYSCORE");

  const client = new FakeRedisQueueClient();
  const driver = new RedisQueueDriver({ client });
  expect(driver.name).toBe("redis");
  expect(driver.ownsClient).toBe(false);
  expect(driver.capabilities).toEqual({
    delay: true,
    priority: false,
    deduplication: true,
    jobLookup: true,
    deadLetter: true,
    stats: true,
    nativeRetry: false,
  });
});

test("RedisQueueDriver rejects priority honestly and handles Streams XADD/XGROUP/XREADGROUP/XACK + RESP3", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  client.resp3Mode = true;

  const driver = new RedisQueueDriver({
    client,
    clock,
    keyPrefix: "test:q",
    pollInterval: 10,
    claimInterval: 500,
    claimIdle: 1_000,
  });

  await expect(driver.enqueue(makeJob("emails", { priority: 1 }))).rejects.toThrow(
    QueueCapabilityError,
  );

  const seen: string[] = [];
  const sub = await driver.consume(
    "emails",
    async (delivery) => {
      seen.push(`${delivery.id}:${delivery.attempt}:${delivery.headers["x-app"]}`);
      if (delivery.id === "j-retry" && delivery.attempt === 1) {
        await delivery.nack({ requeue: true, delay: 100, reason: "retry-later" });
        return;
      }
      if (delivery.id === "j-retry-now" && delivery.attempt === 1) {
        await delivery.nack({ requeue: true, delay: 0, reason: "retry-now" });
        return;
      }
      if (delivery.id === "j-dead") {
        await delivery.nack({ requeue: false, deadLetter: true, reason: "dead-reason" });
        return;
      }
      if (delivery.id === "j-fail") {
        await delivery.nack({ requeue: false, deadLetter: false, reason: "plain-fail" });
        return;
      }
      await delivery.ack();
    },
    { concurrency: 2 },
  );

  // 重复 consume 同队列会命中 BUSYGROUP 并优雅忽略
  const sub2 = await driver.consume("emails", async () => {}, { concurrency: 1 });
  await sub2.close();

  await driver.enqueueBatch([
    makeJob("emails", { id: "j-ok" }),
    makeJob("emails", { id: "j-retry" }),
    makeJob("emails", { id: "j-retry-now" }),
    makeJob("emails", { id: "j-dead" }),
    makeJob("emails", { id: "j-fail" }),
  ]);

  await clock.advance(30);
  expect(seen).toContain("j-ok:1:sunx");
  expect(seen).toContain("j-retry:1:sunx");
  expect(seen).toContain("j-retry-now:2:sunx");
  expect(seen).toContain("j-dead:1:sunx");
  expect(seen).toContain("j-fail:1:sunx");

  // 检查 delayed 统计与 Lua 晋升
  expect((await driver.getJob("emails", "j-retry"))?.status).toBe("delayed");
  await clock.advance(120);
  expect(seen).toContain("j-retry:2:sunx");
  expect((await driver.getJob("emails", "j-retry"))?.status).toBe("completed");
  expect((await driver.getJob("emails", "j-fail"))?.status).toBe("failed");

  // 检查 DLQ 列表、重放与清空
  const dlq = await driver.listDeadLetters("emails");
  expect(dlq.map((d) => ({ id: d.id, reason: d.reason }))).toEqual([
    { id: "j-dead", reason: "dead-reason" },
  ]);
  expect(await driver.replayDeadLetter("emails", "non-existent")).toBe(false);
  expect(await driver.replayDeadLetter("emails", "j-dead")).toBe(true);
  await clock.advance(30);
  // 重放后再次死信，再验证 purgeDeadLetters
  expect(await driver.purgeDeadLetters("emails")).toBe(1);
  expect(await driver.listDeadLetters("emails")).toEqual([]);

  const stats = await driver.getStats("emails");
  expect(stats.completed).toBeGreaterThanOrEqual(3);
  expect(stats.failed).toBeGreaterThanOrEqual(2);

  await sub.close();
  await driver.close();
  // 外部 client 不被 driver.close() 关闭
  expect(client.closed).toBe(false);
  await expect(driver.enqueue(makeJob("emails"))).rejects.toThrow(QueueStoppedError);
});

test("RedisQueueDriver supports deduplication SET NX PX, removeJob, pause/resume, and XAUTOCLAIM recovery", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  const driver = new RedisQueueDriver({
    client,
    clock,
    keyPrefix: "sunx:t",
    consumerGroup: "g1",
    consumerName: "c-new",
    pollInterval: 10,
    claimInterval: 100,
    claimIdle: 500,
  });

  // 1. 去重与过期
  const first = await driver.enqueue(
    makeJob("q", { id: "d1", deduplicationKey: "dk", deduplicationTtl: 200 }),
  );
  const dup = await driver.enqueue(
    makeJob("q", { id: "d2", deduplicationKey: "dk", deduplicationTtl: 200 }),
  );
  expect(first).toEqual({ id: "d1", deduplicated: false });
  expect(dup).toEqual({ id: "d1", deduplicated: true });

  // removeJob 同时清理 Hash、ZSET 和 dedup 键
  expect(await driver.removeJob("q", "d1")).toBe(true);
  expect(await driver.removeJob("q", "d1")).toBe(false);
  expect(await driver.getJob("q", "d1")).toBeUndefined();

  // 2. 暂停/恢复
  await driver.pause("q");
  expect((await driver.getStats("q")).paused).toBe(true);

  const processed: string[] = [];
  const sub = await driver.consume(
    "q",
    async (delivery) => {
      processed.push(delivery.id);
      await delivery.ack();
    },
    { concurrency: 1 },
  );

  // 注入一条崩溃消费者遗留的超时 PEL 消息，验证 XAUTOCLAIM 接管
  const stuckJob = {
    id: "stuck-1",
    queue: "q",
    name: "recover-me",
    payload: JSON.stringify({ recovered: true }),
    headers: {},
    attempt: 0,
    maxAttempts: 3,
    delay: 0,
    createdAt: clock.now(),
    availableAt: clock.now(),
    status: "waiting",
  };
  await client.send("HSET", ["sunx:t:q:jobs", "stuck-1", JSON.stringify(stuckJob)]);
  client.injectStuckPelEntry(
    "sunx:t:q:stream",
    "g1",
    "c-dead",
    { jobId: "stuck-1", envelope: JSON.stringify(stuckJob) },
    clock.now() - 2_000,
  );

  await clock.advance(200);
  expect(processed).toEqual([]); // 队列暂停中

  const other = new RedisQueueDriver({ client, clock, keyPrefix: "sunx:t" });
  await other.resume("q");
  await clock.advance(1_200);
  await other.close();
  expect(processed).toEqual(["stuck-1"]);

  // 3. 包装底层 Redis 异常为 QueueDriverError（入队已合并为原子 Lua 脚本，走 EVALSHA）
  client.failNextCommand = { command: "EVALSHA", error: new Error("ECONNRESET") };
  await expect(driver.enqueue(makeJob("q"))).rejects.toThrow(QueueDriverError);

  sub.pause?.();
  sub.resume?.();
  await sub.close();
  await driver.close();
  expect(await driver.promoteDelayed("q")).toBe(0);
});

test("a delayed read reply cannot start a delivery after another consumer claims and acknowledges it", async () => {
  const clock = new FakeQueueClock();
  const redis = new FakeRedisQueueClient(clock);
  const releaseRead = Promise.withResolvers<void>();
  let held = false;
  const opts = {
    clock,
    pollInterval: 10,
    claimIdle: 200,
    claimInterval: 100,
    removeOnComplete: false,
  };
  const first = new RedisQueueDriver({
    ...opts,
    consumerName: "first",
    client: {
      async send(command, args) {
        const result = await redis.send(command, args);
        if (command === "XREADGROUP" && result && !held) {
          held = true;
          await releaseRead.promise;
        }
        return result;
      },
    },
  });
  const second = new RedisQueueDriver({ ...opts, consumerName: "second", client: redis });
  const seen: string[] = [];
  try {
    await first.enqueue(makeJob("q", { id: "only-job" }));
    await first.consume(
      "q",
      async (d) => {
        seen.push("first");
        await d.ack();
      },
      { concurrency: 1 },
    );
    await clock.advance(10);
    expect(held).toBe(true);
    await second.consume(
      "q",
      async (d) => {
        seen.push("second");
        await d.ack();
      },
      { concurrency: 1 },
    );
    await clock.advance(500);
    expect(seen).toEqual(["second"]);
    releaseRead.resolve();
    await clock.advance(100);
    expect(seen).toEqual(["second"]);
    expect(await second.getStats("q")).toMatchObject({ active: 0, completed: 1 });
  } finally {
    releaseRead.resolve();
    await first.close();
    await second.close();
  }
});

test("losing an ACK reply cannot settle the delivery twice", async () => {
  const clock = new FakeQueueClock();
  const redis = new FakeRedisQueueClient(clock);
  let dropped = false;
  const client = {
    async send(command: string, args: string[]) {
      const result = await redis.send(command, args);
      if (!dropped && command === "EVAL" && args[0] === ACK_JOB_LUA) {
        dropped = true;
        throw new Error("reply lost after commit");
      }
      return result;
    },
  };
  const driver = new RedisQueueDriver({ client, clock, pollInterval: 10 });
  try {
    await driver.consume("q", (delivery) => delivery.ack(), { concurrency: 1 });
    await driver.enqueue(makeJob("q"));
    await clock.advance(100);
    expect(dropped).toBe(true);
    expect(await driver.getStats("q")).toMatchObject({
      completed: 1,
      failed: 0,
      active: 0,
      deadLettered: 0,
    });
    expect(await redis.send("HGET", ["sunx:queue:q:stats", "active"])).toBe("0");
  } finally {
    await driver.close();
  }
});

test("RedisQueueDriver handles subscription pause, unhandled consumer errors, and internal Bun.RedisClient ownership", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  const driver = new RedisQueueDriver({ client, clock, pollInterval: 10 });

  const sub = await driver.consume(
    "err-q",
    async () => {
      throw new Error("boom in redis handler");
    },
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob("err-q", { id: "boom-1" }));
  await clock.advance(30);
  const dlq = await driver.listDeadLetters("err-q");
  expect(dlq.map((d) => d.id)).toEqual(["boom-1"]);

  // 验证内部默认创建 Bun.RedisClient 时 ownsClient === true 且关闭安全
  const ownedDriver = new RedisQueueDriver({ url: "redis://127.0.0.1:6399" });
  expect(ownedDriver.ownsClient).toBe(true);
  await ownedDriver.close();

  // 覆盖 XGROUP 非 BUSYGROUP 失败包装
  client.failNextCommand = { command: "XGROUP", error: new Error("ERR permission denied") };
  await expect(driver.consume("denied-q", async () => {}, { concurrency: 1 })).rejects.toThrow(
    QueueDriverError,
  );

  // 覆盖任务已从 Hash 删除后被消费端读取时的自动丢弃，以及缺少 envelope 字段的脏消息清理
  const subClean = await driver.consume("clean-q", async () => {}, { concurrency: 1 });
  const added = await driver.enqueue(makeJob("clean-q", { id: "vanish-1" }));
  await driver.removeJob("clean-q", added.id);
  await client.send("XADD", ["sunx:queue:clean-q:stream", "*", "badField", "no-envelope"]);
  await clock.advance(30);
  await subClean.close();

  await sub.close();
  await driver.close();
  await flushMicrotasks();
});

test("RedisQueueDriver bounds completed jobs (maxCompletedJobs / completedJobTtl / removeOnComplete) and caps DLQ via MAXLEN", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  const driver = new RedisQueueDriver({
    client,
    clock,
    keyPrefix: "bounded",
    pollInterval: 10,
    maxCompletedJobs: 2,
    completedJobTtl: 500,
    maxDeadLetters: 2,
  });

  const sub = await driver.consume(
    "q",
    async (delivery) => {
      if (delivery.name === "dead") {
        await delivery.nack({ requeue: false, deadLetter: true, reason: `dead-${delivery.id}` });
      } else {
        await delivery.ack();
      }
    },
    { concurrency: 1 },
  );

  // 1. maxCompletedJobs = 2：依次完成 3 条任务，最旧的 c1 被淘汰，c2/c3 仍可 getJob()
  await driver.enqueue(makeJob("q", { id: "c1" }));
  await clock.advance(20);
  await driver.enqueue(makeJob("q", { id: "c2" }));
  await clock.advance(20);
  await driver.enqueue(makeJob("q", { id: "c3" }));
  await clock.advance(20);

  expect(await driver.getJob("q", "c1")).toBeUndefined();
  expect((await driver.getJob("q", "c2"))?.status).toBe("completed");
  expect((await driver.getJob("q", "c3"))?.status).toBe("completed");
  expect(client.getZSetSize("bounded:q:completed")).toBe(2);

  // 2. completedJobTtl = 500：推进时钟超过 TTL 后再完成新任务，过期旧记录自动淘汰
  await clock.advance(600);
  await driver.enqueue(makeJob("q", { id: "c4" }));
  await clock.advance(20);
  expect(await driver.getJob("q", "c2")).toBeUndefined();
  expect(await driver.getJob("q", "c3")).toBeUndefined();
  expect((await driver.getJob("q", "c4"))?.status).toBe("completed");
  expect(client.getZSetSize("bounded:q:completed")).toBe(1);

  // 3. maxDeadLetters = 2：写入 3 条死信后通过 XADD MAXLEN ~ 2 截断，且 listDeadLetters 使用有界 XRANGE COUNT
  await driver.enqueue(makeJob("q", { id: "dlq-1", name: "dead" }));
  await clock.advance(20);
  await driver.enqueue(makeJob("q", { id: "dlq-2", name: "dead" }));
  await clock.advance(20);
  await driver.enqueue(makeJob("q", { id: "dlq-3", name: "dead" }));
  await clock.advance(20);

  expect(client.getStreamLength("bounded:q:dlq")).toBe(2);
  expect((await driver.listDeadLetters("q")).map((d) => d.id)).toEqual(["dlq-2", "dlq-3"]);
  expect((await driver.listDeadLetters("q", { offset: 1, limit: 1 })).map((d) => d.id)).toEqual([
    "dlq-3",
  ]);

  const xrangeCalls = client.commandLog.filter((c) => c.command === "XRANGE");
  expect(xrangeCalls.some((c) => c.args.includes("COUNT"))).toBe(true);
  const dlqXaddCalls = client.commandLog.filter(
    (c) => c.command === "XADD" && c.args[0] === "bounded:q:dlq",
  );
  expect(
    dlqXaddCalls.every(
      (c) => c.args.includes("MAXLEN") && c.args.includes("~") && c.args.includes("2"),
    ),
  ).toBe(true);

  await sub.close();
  await driver.close();

  // 4. removeOnComplete: true：完成确认后立即从 jobs Hash 删除
  const client2 = new FakeRedisQueueClient(clock);
  const ephemDriver = new RedisQueueDriver({
    client: client2,
    clock,
    keyPrefix: "ephem",
    pollInterval: 10,
    removeOnComplete: true,
    completedJobTtl: 0,
  });
  const sub2 = await ephemDriver.consume(
    "fast",
    async (d) => {
      await d.ack();
    },
    { concurrency: 1 },
  );
  await ephemDriver.enqueue(makeJob("fast", { id: "gone-1" }));
  await clock.advance(20);
  expect(await ephemDriver.getJob("fast", "gone-1")).toBeUndefined();
  expect(client2.getHashSize("ephem:fast:jobs")).toBe(0);
  await sub2.close();
  await ephemDriver.close();
});

test("RedisQueueDriver uses EVALSHA with NOSCRIPT fallback, cuts per-job RTT to 2 atomic scripts, and handles legacy stream entries", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  const driver = new RedisQueueDriver({
    client,
    clock,
    keyPrefix: "opt",
    pollInterval: 10,
    claimInterval: 60_000,
    completedJobTtl: 0,
  });

  const handled: string[] = [];
  const sub = await driver.consume(
    "hot",
    async (delivery) => {
      handled.push(delivery.id);
      await delivery.ack();
    },
    { concurrency: 1 },
  );

  // 首个任务会经历一次 NOSCRIPT -> EVAL 缓存预热
  await driver.enqueue(makeJob("hot", { id: "warm-1" }));
  await clock.advance(20);
  expect(handled).toEqual(["warm-1"]);
  expect(client.commandLog.some((c) => c.command === "EVAL")).toBe(true);

  // 清空命令日志，验证热路径：仅 2 次原子 EVALSHA（START + ACK），无 EVAL、无零散 HGET/HSET/XACK/XDEL
  client.commandLog.length = 0;
  await driver.enqueue(makeJob("hot", { id: "hot-1" }));
  const enqueueLogLen = client.commandLog.length;
  await clock.advance(15);
  expect(handled).toEqual(["warm-1", "hot-1"]);

  const consumeCommands = client.commandLog.slice(enqueueLogLen).map((c) => c.command);
  expect(consumeCommands).not.toContain("EVAL");
  expect(consumeCommands).not.toContain("HGET");
  expect(consumeCommands).not.toContain("HSET");
  expect(consumeCommands).not.toContain("HINCRBY");
  expect(consumeCommands).not.toContain("XACK");
  expect(consumeCommands).not.toContain("XDEL");
  // 延迟晋升已按 promoteInterval 节流（默认 100ms），此处窗口内仅执行 start + ack 两个原子脚本
  expect(consumeCommands.filter((c) => c === "EVALSHA").length).toBeGreaterThanOrEqual(2);

  // 模拟 Redis SCRIPT FLUSH：清空缓存后自动回退 EVAL 并恢复 EVALSHA
  client.clearScriptCache();
  client.commandLog.length = 0;
  await driver.enqueue(makeJob("hot", { id: "after-flush" }));
  await clock.advance(20);
  expect(handled).toEqual(["warm-1", "hot-1", "after-flush"]);
  expect(client.commandLog.some((c) => c.command === "EVAL")).toBe(true);

  // 非 NOSCRIPT 的 EVALSHA 异常必须直接包装为 QueueDriverError（不静默回退 EVAL）
  client.failNextCommand = {
    command: "EVALSHA",
    error: new Error("READONLY You can't write against a read only replica"),
  };
  await expect(driver.promoteDelayed("hot")).rejects.toThrow(QueueDriverError);

  // 兼容仅含 envelope 字段（无 jobId 字段）的旧流消息与损坏 envelope
  const legacyJob = makeJob("hot", { id: "legacy-1" });
  const legacyStored = { ...legacyJob, availableAt: clock.now(), status: "waiting" };
  await client.send("HSET", ["opt:hot:jobs", "legacy-1", JSON.stringify(legacyStored)]);
  await client.send("XADD", ["opt:hot:stream", "*", "envelope", JSON.stringify(legacyStored)]);
  await client.send("XADD", ["opt:hot:stream", "*", "envelope", "{corrupt"]);
  await clock.advance(20);
  expect(handled).toContain("legacy-1");

  await sub.close();
  await driver.close();
});

test("RedisQueueDriver persists XAUTOCLAIM cursor, sends XCLAIM JUSTID lease heartbeat, omits envelope from stream, batches enqueue in one Lua call, and uses dlq:index for O(1) replay", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  const capturedLogs: Array<{ level: string; message: string; context?: Record<string, unknown> }> =
    [];
  const driver = new RedisQueueDriver({
    client,
    clock,
    keyPrefix: "perf",
    pollInterval: 50,
    claimIdle: 3_000,
    claimInterval: 1_000,
  });

  // 1. Default logger hook works when options.logger is omitted
  const loggerHookSym = Symbol.for("sunx:queue:setDefaultLogger");
  const driverWithHook = driver as unknown as Record<
    symbol,
    ((logger: unknown) => void) | undefined
  >;
  expect(typeof driverWithHook[loggerHookSym]).toBe("function");
  driverWithHook[loggerHookSym]?.({
    level: "debug",
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message: string, _err: unknown, context?: Record<string, unknown>) => {
      capturedLogs.push({ level: "error", message, context });
    },
    child() {
      return this;
    },
  });

  // 2. Single-Lua enqueueBatch + stream XADD omits duplicate envelope field
  client.commandLog.length = 0;
  const batchRes = await driver.enqueueBatch([
    makeJob("orders", { id: "b1" }),
    makeJob("orders", { id: "b2" }),
    makeJob("orders", { id: "b3" }),
  ]);
  expect(batchRes).toHaveLength(3);
  const scriptCalls = client.commandLog.filter(
    (c) => c.command === "EVALSHA" || c.command === "EVAL",
  );
  // First call warms EVALSHA cache via NOSCRIPT fallback, still a single batch script invocation
  expect(scriptCalls.length).toBeLessThanOrEqual(2);
  const streamDump = (await client.send("XRANGE", ["perf:orders:stream", "-", "+"])) as Array<
    [string, string[]]
  >;
  expect(streamDump).toHaveLength(3);
  for (const [, fields] of streamDump) {
    expect(fields).toContain("jobId");
    expect(fields).not.toContain("envelope");
  }

  // 3. Lease heartbeat sends XCLAIM ... 0 JUSTID during long-running job and stops after settlement
  let releaseJob!: () => void;
  const jobGate = new Promise<void>((resolve) => {
    releaseJob = resolve;
  });
  const sub = await driver.consume(
    "heartbeat",
    async (delivery) => {
      await jobGate;
      await delivery.ack();
    },
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob("heartbeat", { id: "long-1" }));
  await clock.advance(60);
  client.commandLog.length = 0;
  // claimIdle=3000 -> heartbeat interval = 1000ms
  await clock.advance(2_200);
  const heartbeats = client.commandLog.filter(
    (c) => c.command === "XCLAIM" && c.args.includes("JUSTID"),
  );
  expect(heartbeats.length).toBeGreaterThanOrEqual(2);
  releaseJob();
  await flushMicrotasks(50);
  client.commandLog.length = 0;
  await clock.advance(2_000);
  expect(
    client.commandLog.filter((c) => c.command === "XCLAIM" && c.args.includes("JUSTID")),
  ).toHaveLength(0);
  await sub.close();

  // 4. XAUTOCLAIM persists nextCursor across ticks so PEL entries are scanned progressively
  const origSend = client.send.bind(client);
  const seenCursors: string[] = [];
  let cursorStep = 0;
  client.send = async (command, args) => {
    if (command === "XAUTOCLAIM") {
      seenCursors.push(args[4] ?? "");
      cursorStep++;
      return cursorStep === 1 ? ["42-0", [], []] : ["0-0", [], []];
    }
    return origSend(command, args);
  };
  const claimSub = await driver.consume("cursor-q", (d) => d.ack(), { concurrency: 1 });
  await clock.advance(1_050);
  await clock.advance(1_050);
  expect(seenCursors.slice(0, 2)).toEqual(["0-0", "42-0"]);
  await claimSub.close();
  client.send = origSend;

  // 5. dlq:index Hash supports O(1) replayDeadLetter without scanning full DLQ stream
  const dlqSub = await driver.consume(
    "dlq-idx",
    (d) => d.nack({ requeue: false, deadLetter: true, reason: "bad" }),
    { concurrency: 1 },
  );
  await driver.enqueue(makeJob("dlq-idx", { id: "dead-1" }));
  await clock.advance(60);
  await flushMicrotasks(50);
  client.commandLog.length = 0;
  expect(await driver.replayDeadLetter("dlq-idx", "dead-1")).toBe(true);
  expect(
    client.commandLog.some(
      (c) =>
        (c.command === "EVALSHA" || c.command === "EVAL") &&
        c.args.includes("perf:dlq-idx:dlq:index"),
    ),
  ).toBe(true);
  expect(
    client.commandLog.some((c) => c.command === "XRANGE" && c.args[1] === "-" && c.args[2] === "+"),
  ).toBe(false);
  expect(await driver.replayDeadLetter("dlq-idx", "dead-1")).toBe(false);
  await driver.purgeDeadLetters("dlq-idx");
  expect(client.getHashSize("perf:dlq-idx:dlq:index")).toBe(0);
  await dlqSub.close();

  await driver.close();
});
