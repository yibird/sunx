import { createHash } from "node:crypto";
import type { QueueClock, QueueTimerHandle } from "../src/contracts.ts";
import type {
  BullMQJobLike,
  BullMQModuleLike,
  BullMQQueueLike,
  BullMQWorkerLike,
} from "../src/drivers/bullmq/index.ts";
import {
  RABBITMQ_CONSUMER_STATUS,
  type RabbitAsyncMessageLike,
  type RabbitChannelLike,
  type RabbitConnectionLike,
  type RabbitConsumerLike,
  type RabbitConsumerPropsLike,
  type RabbitEnvelopeLike,
  type RabbitMQClientModuleLike,
  type RabbitPublisherLike,
  type RabbitPublisherPropsLike,
} from "../src/drivers/rabbitmq/index.ts";
import {
  ACK_JOB_LUA,
  DEAD_LETTER_JOB_LUA,
  ENQUEUE_BATCH_LUA,
  ENQUEUE_JOB_LUA,
  PROMOTE_DELAYED_LUA,
  REMOVE_JOB_LUA,
  REPLAY_DEAD_LETTER_LUA,
  REQUEUE_JOB_LUA,
  START_JOB_LUA,
  type RedisQueueClient,
} from "../src/drivers/redis/index.ts";

interface ScheduledTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
  unrefCalled: boolean;
}

/** 0ms 确定性假时钟，便于测试延迟任务、超时与定时器无泄漏。 */
export class FakeQueueClock implements QueueClock {
  #now: number;
  #mono = 0;
  #nextId = 1;
  readonly #timers = new Map<number, ScheduledTimer>();

  constructor(initialNow = 1_700_000_000_000) {
    this.#now = initialNow;
  }

  get pendingTimerCount(): number {
    return this.#timers.size;
  }

  now(): number {
    return this.#now;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, delay: number): QueueTimerHandle {
    const id = this.#nextId++;
    const entry: ScheduledTimer = {
      id,
      dueAt: this.#now + Math.max(0, delay),
      callback,
      cancelled: false,
      unrefCalled: false,
    };
    this.#timers.set(id, entry);
    return {
      unref() {
        entry.unrefCalled = true;
      },
      [Symbol.for("sunx:fake-timer-id")]: id,
    } as QueueTimerHandle;
  }

  clearTimeout(handle: QueueTimerHandle): void {
    const id = (handle as Record<symbol, number | undefined>)[Symbol.for("sunx:fake-timer-id")];
    if (id === undefined) return;
    const entry = this.#timers.get(id);
    if (entry) {
      entry.cancelled = true;
      this.#timers.delete(id);
    }
  }

  /** 推进假时钟并按到期时间顺序触发所有到期回调，每步让出微任务队列。 */
  async advance(ms: number): Promise<void> {
    const target = this.#now + Math.max(0, ms);
    while (true) {
      let next: ScheduledTimer | undefined;
      for (const timer of this.#timers.values()) {
        if (timer.cancelled) continue;
        if (
          timer.dueAt <= target &&
          (!next || timer.dueAt < next.dueAt || (timer.dueAt === next.dueAt && timer.id < next.id))
        ) {
          next = timer;
        }
      }
      if (!next) break;
      const step = Math.max(0, next.dueAt - this.#now);
      this.#now = next.dueAt;
      this.#mono += step;
      this.#timers.delete(next.id);
      next.callback();
      await flushMicrotasks();
    }
    if (target > this.#now) {
      this.#mono += target - this.#now;
      this.#now = target;
    }
    await flushMicrotasks();
  }
}

export async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeout = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeout}ms.`);
    }
    await Bun.sleep(5);
  }
}

// ============================================================================
// Fake Redis 客户端（完整模拟 Streams + PEL + XAUTOCLAIM + ZSET + Hash + SET NX PX + Lua EVAL）
// ============================================================================

interface FakeStreamItem {
  readonly id: string;
  readonly fields: Map<string, string>;
}

interface FakePelItem {
  readonly entryId: string;
  consumer: string;
  deliveredAt: number;
}

interface FakeConsumerGroup {
  lastReadIndex: number;
  readonly pel: Map<string, FakePelItem>;
}

interface FakeStringKey {
  readonly value: string;
  readonly expiresAt?: number;
}

export class FakeRedisQueueClient implements RedisQueueClient {
  readonly #clock: QueueClock;
  readonly #strings = new Map<string, FakeStringKey>();
  readonly #hashes = new Map<string, Map<string, string>>();
  readonly #zsets = new Map<string, Map<string, number>>();
  readonly #streams = new Map<string, FakeStreamItem[]>();
  readonly #groups = new Map<string, Map<string, FakeConsumerGroup>>();
  readonly #scriptCache = new Map<string, string>();
  #seq = 0;
  closed = false;
  resp3Mode = false;
  failNextCommand?: { readonly command: string; readonly error: Error };
  /**
   * 注入指定 Lua 脚本接下来 `times`（默认 1）次执行失败。
   * 比 `failNextCommand` 更细粒度：START / ACK / 重投 / 死信 / 入队全部走 `EVALSHA`，
   * 仅凭命令名无法区分具体脚本。
   */
  failScript?: { readonly source: string; readonly error: Error; readonly times?: number };
  readonly commandLog: Array<{ readonly command: string; readonly args: readonly string[] }> = [];

  constructor(
    clock: QueueClock = {
      now: () => Date.now(),
      monotonicNow: () => performance.now(),
      setTimeout: (cb, ms) => setTimeout(cb, ms) as unknown as QueueTimerHandle,
      clearTimeout: (h) => clearTimeout(h as unknown as ReturnType<typeof setTimeout>),
    },
  ) {
    this.#clock = clock;
  }

  get connected(): boolean {
    return !this.closed;
  }

  close(): void {
    this.closed = true;
  }

  /** 清空模拟 Redis 脚本缓存（用于测试 `EVALSHA` 命中 `NOSCRIPT` 后自动回退 `EVAL`）。 */
  clearScriptCache(): void {
    this.#scriptCache.clear();
  }

  getHashSize(key: string): number {
    return this.#hashes.get(key)?.size ?? 0;
  }

  getZSetSize(key: string): number {
    return this.#zsets.get(key)?.size ?? 0;
  }

  getStreamLength(key: string): number {
    return this.#streams.get(key)?.length ?? 0;
  }

  /** 向指定 Stream 的消费组注入一条未确认的 PEL 消息（用于测试 XAUTOCLAIM 超时接管）。 */
  injectStuckPelEntry(
    streamKey: string,
    groupName: string,
    deadConsumer: string,
    fields: Record<string, string>,
    deliveredAt: number,
  ): string {
    const stream = this.#getStream(streamKey);
    const id = `${this.#clock.now()}-${++this.#seq}`;
    const map = new Map(Object.entries(fields));
    stream.push({ id, fields: map });
    const group = this.#getGroupMap(streamKey).get(groupName);
    if (group) {
      group.lastReadIndex = stream.length;
      group.pel.set(id, { entryId: id, consumer: deadConsumer, deliveredAt });
    }
    return id;
  }

  async send(command: string, args: string[]): Promise<unknown> {
    const cmd = command.toUpperCase();
    this.commandLog.push({ command: cmd, args: [...args] });
    if (this.failNextCommand && this.failNextCommand.command === cmd) {
      const err = this.failNextCommand.error;
      this.failNextCommand = undefined;
      throw err;
    }

    switch (cmd) {
      case "SET":
        return this.#cmdSet(args);
      case "GET":
        return this.#cmdGet(args[0]!);
      case "DEL":
        return this.#cmdDel(args);
      case "HSET":
        return this.#cmdHSet(args);
      case "HGET":
        return this.#hashes.get(args[0]!)?.get(args[1]!) ?? null;
      case "HDEL":
        return this.#cmdHDel(args);
      case "HGETALL":
        return this.#cmdHGetAll(args[0]!);
      case "HINCRBY":
        return this.#cmdHIncrBy(args[0]!, args[1]!, Number(args[2]!));
      case "ZADD":
        return this.#cmdZAdd(args[0]!, Number(args[1]!), args[2]!);
      case "ZREM":
        return this.#cmdZRem(args);
      case "ZCARD":
        return this.#zsets.get(args[0]!)?.size ?? 0;
      case "XADD":
        return this.#cmdXAdd(args);
      case "XGROUP":
        return this.#cmdXGroup(args);
      case "XREADGROUP":
        return this.#cmdXReadGroup(args);
      case "XACK":
        return this.#cmdXAck(args);
      case "XDEL":
        return this.#cmdXDel(args);
      case "XLEN":
        return this.#streams.get(args[0]!)?.length ?? 0;
      case "XRANGE":
        return this.#cmdXRange(args);
      case "XAUTOCLAIM":
        return this.#cmdXAutoClaim(args);
      case "XCLAIM":
        return this.#cmdXClaim(args);
      case "EVAL":
        return this.#cmdEval(args);
      case "EVALSHA":
        return this.#cmdEvalSha(args);
      default:
        throw new Error(`Unsupported fake Redis command: ${cmd}`);
    }
  }

  #getStream(key: string): FakeStreamItem[] {
    let list = this.#streams.get(key);
    if (!list) {
      list = [];
      this.#streams.set(key, list);
    }
    return list;
  }

  #getGroupMap(streamKey: string): Map<string, FakeConsumerGroup> {
    let map = this.#groups.get(streamKey);
    if (!map) {
      map = new Map();
      this.#groups.set(streamKey, map);
    }
    return map;
  }

  #cmdSet(args: string[]): string | null {
    const key = args[0]!;
    const value = args[1]!;
    const nx = args.includes("NX");
    const pxIdx = args.indexOf("PX");
    const ttl = pxIdx !== -1 ? Number(args[pxIdx + 1]!) : undefined;
    const now = this.#clock.now();

    const existing = this.#strings.get(key);
    if (existing && existing.expiresAt !== undefined && existing.expiresAt <= now) {
      this.#strings.delete(key);
    }
    if (nx && this.#strings.has(key)) {
      return null;
    }
    this.#strings.set(key, {
      value,
      ...(ttl === undefined ? {} : { expiresAt: now + ttl }),
    });
    return "OK";
  }

  #cmdGet(key: string): string | null {
    const existing = this.#strings.get(key);
    if (!existing) return null;
    if (existing.expiresAt !== undefined && existing.expiresAt <= this.#clock.now()) {
      this.#strings.delete(key);
      return null;
    }
    return existing.value;
  }

  #cmdDel(keys: string[]): number {
    let count = 0;
    for (const key of keys) {
      if (this.#strings.delete(key)) count++;
      if (this.#hashes.delete(key)) count++;
      if (this.#zsets.delete(key)) count++;
      if (this.#streams.delete(key)) count++;
    }
    return count;
  }

  #cmdHSet(args: string[]): number {
    const key = args[0]!;
    let hash = this.#hashes.get(key);
    if (!hash) {
      hash = new Map();
      this.#hashes.set(key, hash);
    }
    let added = 0;
    for (let i = 1; i + 1 < args.length; i += 2) {
      if (!hash.has(args[i]!)) added++;
      hash.set(args[i]!, args[i + 1]!);
    }
    return added;
  }

  #cmdHGetAll(key: string): unknown {
    const hash = this.#hashes.get(key);
    if (!hash) return this.resp3Mode ? {} : [];
    if (this.resp3Mode) {
      const obj: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [k, v] of hash.entries()) obj[k] = v;
      return obj;
    }
    const flat: string[] = [];
    for (const [k, v] of hash.entries()) flat.push(k, v);
    return flat;
  }

  #cmdHIncrBy(key: string, field: string, delta: number): number {
    let hash = this.#hashes.get(key);
    if (!hash) {
      hash = new Map();
      this.#hashes.set(key, hash);
    }
    const next = Number(hash.get(field) ?? "0") + delta;
    hash.set(field, String(next));
    return next;
  }

  #cmdZAdd(key: string, score: number, member: string): number {
    let zset = this.#zsets.get(key);
    if (!zset) {
      zset = new Map();
      this.#zsets.set(key, zset);
    }
    const existed = zset.has(member);
    zset.set(member, score);
    return existed ? 0 : 1;
  }

  #cmdHDel(args: string[]): number {
    const hash = this.#hashes.get(args[0]!);
    if (!hash) return 0;
    let removed = 0;
    for (let i = 1; i < args.length; i++) {
      if (hash.delete(args[i]!)) removed += 1;
    }
    return removed;
  }

  #cmdZRem(args: string[]): number {
    const zset = this.#zsets.get(args[0]!);
    if (!zset) return 0;
    let removed = 0;
    for (let i = 1; i < args.length; i++) {
      if (zset.delete(args[i]!)) removed += 1;
    }
    return removed;
  }

  #cmdXAdd(args: string[]): string {
    const streamKey = args[0]!;
    let idx = 1;
    let maxLen: number | undefined;
    if (args[idx]?.toUpperCase() === "MAXLEN") {
      idx += 1;
      if (args[idx] === "~" || args[idx] === "=") {
        idx += 1;
      }
      maxLen = Number(args[idx]!);
      idx += 1;
    }
    const idArg = args[idx]!;
    idx += 1;
    const id = idArg === "*" ? `${this.#clock.now()}-${++this.#seq}` : idArg;
    const fields = new Map<string, string>();
    for (let i = idx; i + 1 < args.length; i += 2) {
      fields.set(args[i]!, args[i + 1]!);
    }
    const stream = this.#getStream(streamKey);
    stream.push({ id, fields });
    if (maxLen !== undefined && Number.isFinite(maxLen) && stream.length > maxLen) {
      const excess = stream.length - maxLen;
      stream.splice(0, excess);
      for (const group of this.#getGroupMap(streamKey).values()) {
        group.lastReadIndex = Math.max(0, group.lastReadIndex - excess);
      }
    }
    return id;
  }

  #cmdXGroup(args: string[]): string {
    const sub = args[0]!.toUpperCase();
    if (sub !== "CREATE") throw new Error(`Unsupported XGROUP subcommand: ${sub}`);
    const streamKey = args[1]!;
    const groupName = args[2]!;
    const mkstream = args.includes("MKSTREAM");
    if (mkstream) this.#getStream(streamKey);
    const groups = this.#getGroupMap(streamKey);
    if (groups.has(groupName)) {
      throw new Error("BUSYGROUP Consumer Group name already exists");
    }
    groups.set(groupName, { lastReadIndex: 0, pel: new Map() });
    return "OK";
  }

  #encodeFields(fields: Map<string, string>): unknown {
    if (this.resp3Mode) {
      const obj: Record<string, string> = {};
      for (const [k, v] of fields.entries()) obj[k] = v;
      return obj;
    }
    const arr: string[] = [];
    for (const [k, v] of fields.entries()) arr.push(k, v);
    return arr;
  }

  #cmdXReadGroup(args: string[]): unknown {
    // GROUP <group> <consumer> COUNT <count> STREAMS <key> >
    const groupName = args[1]!;
    const consumerName = args[2]!;
    const countIdx = args.indexOf("COUNT");
    const count = countIdx !== -1 ? Number(args[countIdx + 1]!) : 10;
    const streamsIdx = args.indexOf("STREAMS");
    const streamKey = args[streamsIdx + 1]!;

    const stream = this.#getStream(streamKey);
    const group = this.#getGroupMap(streamKey).get(groupName);
    if (!group) throw new Error(`NOGROUP No such consumer group ${groupName}`);

    const entries: Array<[string, unknown]> = [];
    while (group.lastReadIndex < stream.length && entries.length < count) {
      const item = stream[group.lastReadIndex]!;
      group.lastReadIndex += 1;
      group.pel.set(item.id, {
        entryId: item.id,
        consumer: consumerName,
        deliveredAt: this.#clock.now(),
      });
      entries.push([item.id, this.#encodeFields(item.fields)]);
    }

    if (entries.length === 0) return null;
    if (this.resp3Mode) {
      return { [streamKey]: entries };
    }
    return [[streamKey, entries]];
  }

  #cmdXAck(args: string[]): number {
    const streamKey = args[0]!;
    const groupName = args[1]!;
    const group = this.#getGroupMap(streamKey).get(groupName);
    if (!group) return 0;
    let acked = 0;
    for (const id of args.slice(2)) {
      if (group.pel.delete(id)) acked++;
    }
    return acked;
  }

  #cmdXDel(args: string[]): number {
    const streamKey = args[0]!;
    const stream = this.#streams.get(streamKey);
    if (!stream) return 0;
    const ids = new Set(args.slice(1));
    let removed = 0;
    for (let i = stream.length - 1; i >= 0; i--) {
      if (ids.has(stream[i]!.id)) {
        stream.splice(i, 1);
        removed++;
        // 同步调整消费组读取游标，避免删除已读元素后跳过后续新元素
        for (const group of this.#getGroupMap(streamKey).values()) {
          if (i < group.lastReadIndex) group.lastReadIndex = Math.max(0, group.lastReadIndex - 1);
        }
      }
    }
    return removed;
  }

  #cmdXRange(args: string[]): unknown {
    const streamKey = args[0]!;
    const start = args[1] ?? "-";
    const end = args[2] ?? "+";
    const stream = this.#streams.get(streamKey) ?? [];
    const countIdx = args.findIndex((a) => a.toUpperCase() === "COUNT");
    const limit = countIdx !== -1 ? Number(args[countIdx + 1]!) : stream.length;
    const filtered = stream.filter(
      (item) => (start === "-" || item.id >= start) && (end === "+" || item.id <= end),
    );
    return filtered
      .slice(0, Math.max(0, limit))
      .map((item) => [item.id, this.#encodeFields(item.fields)]);
  }

  #cmdXClaim(args: string[]): unknown {
    // XCLAIM key group consumer min-idle-time id [id ...] [JUSTID]
    const streamKey = args[0]!;
    const groupName = args[1]!;
    const consumerName = args[2]!;
    const minIdle = Number(args[3]!);
    const justId = args.includes("JUSTID");
    const ids = args.slice(4).filter((arg) => arg.toUpperCase() !== "JUSTID");

    const stream = this.#getStream(streamKey);
    const group = this.#getGroupMap(streamKey).get(groupName);
    if (!group) return [];

    const now = this.#clock.now();
    const claimed: unknown[] = [];
    for (const id of ids) {
      const pelEntry = group.pel.get(id);
      if (!pelEntry) continue;
      if (now - pelEntry.deliveredAt >= minIdle) {
        pelEntry.consumer = consumerName;
        pelEntry.deliveredAt = now;
        if (justId) {
          claimed.push(id);
        } else {
          const item = stream.find((entry) => entry.id === id);
          if (item) claimed.push([item.id, this.#encodeFields(item.fields)]);
        }
      }
    }
    return claimed;
  }

  #cmdXAutoClaim(args: string[]): unknown {
    // XAUTOCLAIM key group consumer min-idle-time start [COUNT count]
    const streamKey = args[0]!;
    const groupName = args[1]!;
    const consumerName = args[2]!;
    const minIdle = Number(args[3]!);
    const startCursor = args[4] ?? "0-0";
    const countIdx = args.indexOf("COUNT");
    const count = countIdx !== -1 ? Number(args[countIdx + 1]!) : 10;

    const stream = this.#getStream(streamKey);
    const group = this.#getGroupMap(streamKey).get(groupName);
    if (!group) return ["0-0", []];

    const now = this.#clock.now();
    const pelEntries = [...group.pel.values()].sort((a, b) =>
      a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0,
    );
    const claimed: Array<[string, unknown]> = [];
    let nextCursor = "0-0";
    let passedStart = startCursor === "0-0";
    for (let i = 0; i < pelEntries.length; i++) {
      const pelEntry = pelEntries[i]!;
      if (!passedStart) {
        if (pelEntry.entryId < startCursor) continue;
        passedStart = true;
      }
      if (claimed.length >= count) {
        nextCursor = pelEntry.entryId;
        break;
      }
      if (now - pelEntry.deliveredAt >= minIdle) {
        pelEntry.consumer = consumerName;
        pelEntry.deliveredAt = now;
        const item = stream.find((entry) => entry.id === pelEntry.entryId);
        if (item) {
          claimed.push([item.id, this.#encodeFields(item.fields)]);
        }
      }
    }
    return [nextCursor, claimed];
  }

  #cmdEval(args: string[]): unknown {
    const source = args[0]!;
    const sha1 = createHash("sha1").update(source).digest("hex");
    this.#scriptCache.set(sha1, source);
    return this.#execScript(source, args.slice(1));
  }

  #cmdEvalSha(args: string[]): unknown {
    const sha1 = args[0]!;
    const source = this.#scriptCache.get(sha1);
    if (source === undefined) {
      throw new Error("NOSCRIPT No matching script. Please use EVAL.");
    }
    return this.#execScript(source, args.slice(1));
  }

  #execScript(source: string, rest: string[]): unknown {
    const injected = this.failScript;
    if (injected !== undefined && injected.source === source) {
      const remaining = (injected.times ?? 1) - 1;
      this.failScript = remaining > 0 ? { ...injected, times: remaining } : undefined;
      throw injected.error;
    }

    const numKeys = Number(rest[0]!);
    const keys = rest.slice(1, 1 + numKeys);
    const argv = rest.slice(1 + numKeys);

    if (source === PROMOTE_DELAYED_LUA) {
      const delayedKey = keys[0]!;
      const streamKey = keys[1]!;
      const jobsKey = keys[2]!;
      const now = Number(argv[0]!);
      const limit = Number(argv[1]!);

      const zset = this.#zsets.get(delayedKey);
      const jobs = this.#hashes.get(jobsKey);
      if (!zset) return 0;

      const due = [...zset.entries()]
        .filter(([, score]) => score <= now)
        .sort((a, b) => a[1] - b[1])
        .slice(0, limit);

      let count = 0;
      for (const [id] of due) {
        zset.delete(id);
        if (jobs?.has(id)) {
          this.#cmdXAdd([streamKey, "*", "jobId", id]);
          count += 1;
        }
      }
      return count;
    }

    if (source === START_JOB_LUA) {
      const jobsKey = keys[0]!;
      const statsKey = keys[1]!;
      const streamKey = keys[2]!;
      const jobId = argv[0]!;
      const groupName = argv[1]!;
      const entryId = argv[2]!;
      const startedAt = Number(argv[3]!);
      const pending = this.#getGroupMap(streamKey).get(groupName)?.pel.get(entryId);
      if (!pending || pending.consumer !== argv[5]) return null;

      const raw = this.#hashes.get(jobsKey)?.get(jobId);
      if (raw === undefined) {
        if (this.#cmdHDel([statsKey, `lease:${entryId}`])) this.#cmdHIncrBy(statsKey, "active", -1);
        this.#cmdXAck([streamKey, groupName, entryId]);
        this.#cmdXDel([streamKey, entryId]);
        return null;
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      parsed.attempt = (Number(parsed.attempt ?? 0) || 0) + 1;
      parsed.status = "active";
      parsed.startedAt = startedAt;
      const updated = JSON.stringify(parsed);
      this.#cmdHSet([jobsKey, jobId, updated]);
      if (this.#cmdHSet([statsKey, `lease:${entryId}`, argv[4]!]))
        this.#cmdHIncrBy(statsKey, "active", 1);
      return updated;
    }

    if (source === ACK_JOB_LUA) {
      const jobsKey = keys[0]!;
      const statsKey = keys[1]!;
      const streamKey = keys[2]!;
      const completedKey = keys[3]!;
      const jobId = argv[0]!;
      const groupName = argv[1]!;
      const entryId = argv[2]!;
      const removeOnComplete = argv[3] === "1";
      const updatedJson = argv[4]!;
      const finishedAt = Number(argv[5] ?? 0);
      const maxKeep = Number(argv[6] ?? 10_000);
      const ttl = Number(argv[7] ?? 0);
      const statField = argv[8] || "completed";
      if (this.#hashes.get(statsKey)?.get(`lease:${entryId}`) !== argv[9]) return 0;
      this.#cmdHDel([statsKey, `lease:${entryId}`]);

      if (removeOnComplete) {
        this.#cmdHDel([jobsKey, jobId]);
        this.#cmdZRem([completedKey, jobId]);
      } else if (this.#hashes.get(jobsKey)?.has(jobId)) {
        this.#cmdHSet([jobsKey, jobId, updatedJson]);
        this.#cmdZAdd(completedKey, finishedAt, jobId);
        this.#evictTerminal(jobsKey, completedKey, finishedAt, maxKeep, ttl);
      }

      this.#cmdHIncrBy(statsKey, statField, 1);
      this.#cmdHIncrBy(statsKey, "active", -1);
      this.#cmdXAck([streamKey, groupName, entryId]);
      this.#cmdXDel([streamKey, entryId]);
      return 1;
    }

    if (source === ENQUEUE_JOB_LUA) {
      const jobsKey = keys[0]!;
      const delayedKey = keys[1]!;
      const streamKey = keys[2]!;
      const jobId = argv[0]!;
      const raw = argv[1]!;
      const availableAt = Number(argv[2] ?? 0);
      const delayed = argv[3] === "1";
      if (keys[3]) {
        const existing = this.#cmdGet(keys[3]);
        if (existing !== null) return existing;
        this.#cmdSet([keys[3], jobId, "PX", argv[4]!]);
      }

      this.#cmdHSet([jobsKey, jobId, raw]);
      if (delayed) {
        this.#cmdZAdd(delayedKey, availableAt, jobId);
      } else {
        this.#cmdXAdd([streamKey, "*", "jobId", jobId]);
      }
      return 1;
    }

    if (source === ENQUEUE_BATCH_LUA) {
      const jobsKey = keys[0]!;
      const delayedKey = keys[1]!;
      const streamKey = keys[2]!;
      const count = Number(argv[0] ?? 0);
      const results: Array<string | number> = [];
      let offset = 1;
      for (let i = 0; i < count; i++) {
        const id = argv[offset]!;
        const raw = argv[offset + 1]!;
        const availableAt = Number(argv[offset + 2] ?? 0);
        const delayed = argv[offset + 3] === "1";
        const dedupIdx = Number(argv[offset + 4] ?? 0);
        const dedupTtl = argv[offset + 5]!;
        offset += 6;
        let dup: string | null = null;
        if (dedupIdx > 0) {
          const dedupKey = keys[2 + dedupIdx]!;
          const existing = this.#cmdGet(dedupKey);
          if (existing !== null) {
            dup = existing;
          } else {
            this.#cmdSet([dedupKey, id, "PX", dedupTtl]);
          }
        }
        if (dup !== null) {
          results.push(dup);
        } else {
          this.#cmdHSet([jobsKey, id, raw]);
          if (delayed) {
            this.#cmdZAdd(delayedKey, availableAt, id);
          } else {
            this.#cmdXAdd([streamKey, "*", "jobId", id]);
          }
          results.push(1);
        }
      }
      return results;
    }

    if (source === REQUEUE_JOB_LUA) {
      const jobsKey = keys[0]!;
      const delayedKey = keys[1]!;
      const streamKey = keys[2]!;
      const statsKey = keys[3]!;
      const jobId = argv[0]!;
      const updatedJson = argv[1]!;
      const availableAt = Number(argv[2] ?? 0);
      const delayed = argv[3] === "1";
      const groupName = argv[4]!;
      const entryId = argv[5]!;
      if (this.#hashes.get(statsKey)?.get(`lease:${entryId}`) !== argv[6]) return 0;
      this.#cmdHDel([statsKey, `lease:${entryId}`]);

      if (this.#hashes.get(jobsKey)?.has(jobId)) {
        this.#cmdHSet([jobsKey, jobId, updatedJson]);
        if (delayed) {
          this.#cmdZAdd(delayedKey, availableAt, jobId);
        } else {
          this.#cmdXAdd([streamKey, "*", "jobId", jobId]);
        }
      }
      this.#cmdHIncrBy(statsKey, "active", -1);
      this.#cmdXAck([streamKey, groupName, entryId]);
      this.#cmdXDel([streamKey, entryId]);
      return 1;
    }

    if (source === DEAD_LETTER_JOB_LUA) {
      const jobsKey = keys[0]!;
      const completedKey = keys[1]!;
      const dlqKey = keys[2]!;
      const statsKey = keys[3]!;
      const streamKey = keys[4]!;
      const jobId = argv[0]!;
      const updatedJson = argv[1]!;
      const finishedAt = Number(argv[2] ?? 0);
      const recordJson = argv[3]!;
      const maxKeep = Number(argv[4] ?? 10_000);
      const ttl = Number(argv[5] ?? 0);
      const maxDeadLetters = argv[6]!;
      const groupName = argv[7]!;
      const entryId = argv[8]!;
      if (this.#hashes.get(statsKey)?.get(`lease:${entryId}`) !== argv[9]) return 0;
      this.#cmdHDel([statsKey, `lease:${entryId}`]);

      if (this.#hashes.get(jobsKey)?.has(jobId)) {
        this.#cmdHSet([jobsKey, jobId, updatedJson]);
        this.#cmdZAdd(completedKey, finishedAt, jobId);
        this.#evictTerminal(jobsKey, completedKey, finishedAt, maxKeep, ttl);
      }
      const dlqIndexKey = keys[5];
      const dlqEntryId = this.#cmdXAdd([
        dlqKey,
        "MAXLEN",
        "~",
        maxDeadLetters,
        "*",
        "jobId",
        jobId,
        "record",
        recordJson,
      ]);
      if (dlqIndexKey) {
        this.#cmdHSet([dlqIndexKey, jobId, dlqEntryId]);
      }
      this.#cmdHIncrBy(statsKey, "failed", 1);
      this.#cmdHIncrBy(statsKey, "active", -1);
      this.#cmdXAck([streamKey, groupName, entryId]);
      this.#cmdXDel([streamKey, entryId]);
      return 1;
    }

    if (source === REMOVE_JOB_LUA) {
      const jobsKey = keys[0]!;
      const delayedKey = keys[1]!;
      const completedKey = keys[2]!;
      const jobId = argv[0]!;
      const dedupPrefix = argv[1]!;

      const raw = this.#hashes.get(jobsKey)?.get(jobId);
      if (raw === undefined) return null;
      this.#cmdHDel([jobsKey, jobId]);
      this.#cmdZRem([delayedKey, jobId]);
      this.#cmdZRem([completedKey, jobId]);
      const parsed = JSON.parse(raw) as { deduplicationKey?: unknown };
      if (typeof parsed.deduplicationKey === "string") {
        this.#cmdDel([`${dedupPrefix}${parsed.deduplicationKey}`]);
      }
      return 1;
    }

    if (source === REPLAY_DEAD_LETTER_LUA) {
      const dlqKey = keys[0]!;
      const dlqIndexKey = keys[1]!;
      const jobsKey = keys[2]!;
      const completedKey = keys[3]!;
      const streamKey = keys[4]!;
      const jobId = argv[0]!;
      const nowMs = Number(argv[1] ?? 0);

      const entryId = this.#hashes.get(dlqIndexKey)?.get(jobId);
      if (!entryId) return 0;
      this.#cmdHDel([dlqIndexKey, jobId]);
      const stream = this.#streams.get(dlqKey) ?? [];
      const match = stream.find((item) => item.id === entryId);
      if (!match) return 0;
      const recordJson = match.fields.get("record");
      if (!recordJson) return 0;
      this.#cmdXDel([dlqKey, entryId]);
      const record = JSON.parse(recordJson) as Record<string, unknown>;
      const existingRaw = this.#hashes.get(jobsKey)?.get(jobId);
      const existing = existingRaw
        ? (JSON.parse(existingRaw) as Record<string, unknown>)
        : undefined;
      const replayed: Record<string, unknown> = {
        id: record.id,
        queue: record.queue,
        name: record.name,
        payload: record.payload,
        headers: record.headers,
        attempt: 0,
        maxAttempts: record.maxAttempts,
        delay: 0,
        createdAt: record.createdAt,
        availableAt: nowMs,
        status: "waiting",
      };
      if (existing?.backoff !== undefined) replayed.backoff = existing.backoff;
      if (existing?.timeout !== undefined) replayed.timeout = existing.timeout;
      if (existing?.deduplicationKey !== undefined) {
        replayed.deduplicationKey = existing.deduplicationKey;
      }
      if (existing?.driverOptions !== undefined) replayed.driverOptions = existing.driverOptions;
      this.#cmdZRem([completedKey, jobId]);
      this.#cmdHSet([jobsKey, jobId, JSON.stringify(replayed)]);
      this.#cmdXAdd([streamKey, "*", "jobId", jobId]);
      return 1;
    }

    throw new Error("Unsupported fake Redis Lua script");
  }

  /** 镜像 `EVICT_TERMINAL_LUA`：按 TTL 与 maxKeep 有界淘汰最旧的终态记录（单次最多 100 条）。 */
  #evictTerminal(
    jobsKey: string,
    completedKey: string,
    finishedAt: number,
    maxKeep: number,
    ttl: number,
  ): void {
    const zset = this.#zsets.get(completedKey);
    if (!zset) return;
    const ordered = (): Array<[string, number]> =>
      [...zset.entries()].sort((a, b) =>
        a[1] !== b[1] ? a[1] - b[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      );
    const removeAll = (ids: readonly string[]): void => {
      if (ids.length === 0) return;
      this.#cmdHDel([jobsKey, ...ids]);
      this.#cmdZRem([completedKey, ...ids]);
    };

    if (ttl > 0) {
      const cutoff = finishedAt - ttl;
      removeAll(
        ordered()
          .filter(([, score]) => score <= cutoff)
          .slice(0, 100)
          .map(([id]) => id),
      );
    }
    const card = zset.size;
    if (card > maxKeep) {
      removeAll(
        ordered()
          .slice(0, Math.min(card - maxKeep, 100))
          .map(([id]) => id),
      );
    }
  }
}

// ============================================================================
// Fake BullMQ 模块（支持 Queue / Worker / nativeRetry / priority / delay / UnrecoverableError）
// ============================================================================

interface FakeBullJobRecord {
  id: string;
  name: string;
  data: unknown;
  opts: Record<string, unknown>;
  state: "waiting" | "delayed" | "active" | "completed" | "failed";
  attemptsMade: number;
  timestamp: number;
  processedOn?: number;
  finishedOn?: number;
  failedReason?: string;
  discarded: boolean;
  availableAt: number;
  sequence: number;
}

class FakeBullUnrecoverableError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "UnrecoverableError";
  }
}

export function createFakeBullMQModule(clock?: QueueClock): {
  readonly module: BullMQModuleLike;
  readonly stats: {
    queuesCreated: number;
    workersCreated: number;
    queuesClosed: number;
    workersClosed: number;
  };
} {
  const nowFn = (): number => clock?.now() ?? Date.now();
  const scheduleFn = (cb: () => void, ms: number): void => {
    if (clock) {
      const h = clock.setTimeout(cb, ms);
      h.unref?.();
    } else {
      const t = setTimeout(cb, ms);
      t.unref?.();
    }
  };

  interface QueueBucket {
    readonly jobs: Map<string, FakeBullJobRecord>;
    readonly workers: Set<FakeWorkerRuntime>;
    paused: boolean;
  }
  interface FakeWorkerRuntime {
    readonly processor: (job: BullMQJobLike) => Promise<unknown>;
    readonly concurrency: number;
    inFlight: number;
    paused: boolean;
    closed: boolean;
  }

  const buckets = new Map<string, QueueBucket>();
  let seq = 0;
  const stats = { queuesCreated: 0, workersCreated: 0, queuesClosed: 0, workersClosed: 0 };

  const getBucket = (name: string): QueueBucket => {
    let bucket = buckets.get(name);
    if (!bucket) {
      bucket = { jobs: new Map(), workers: new Set(), paused: false };
      buckets.set(name, bucket);
    }
    return bucket;
  };

  const wrapJob = (bucket: QueueBucket, rec: FakeBullJobRecord): BullMQJobLike => ({
    get id() {
      return rec.id;
    },
    get name() {
      return rec.name;
    },
    get data() {
      return rec.data;
    },
    get attemptsMade() {
      return rec.attemptsMade;
    },
    get timestamp() {
      return rec.timestamp;
    },
    get processedOn() {
      return rec.processedOn;
    },
    get finishedOn() {
      return rec.finishedOn;
    },
    get failedReason() {
      return rec.failedReason;
    },
    get opts() {
      return rec.opts as BullMQJobLike["opts"];
    },
    async getState() {
      return rec.state;
    },
    async remove() {
      bucket.jobs.delete(rec.id);
    },
    async retry() {
      rec.state = "waiting";
      rec.attemptsMade = 0;
      rec.discarded = false;
      rec.failedReason = undefined;
      rec.availableAt = nowFn();
      rec.sequence = ++seq;
      pump(bucket);
    },
    discard() {
      rec.discarded = true;
    },
  });

  const pump = (bucket: QueueBucket): void => {
    if (bucket.paused) return;
    const now = nowFn();
    for (const rec of bucket.jobs.values()) {
      if (rec.state === "delayed" && rec.availableAt <= now) {
        rec.state = "waiting";
      }
    }

    const ready = [...bucket.jobs.values()]
      .filter((r) => r.state === "waiting")
      .sort((a, b) => {
        const ap = (a.opts.priority as number | undefined) ?? Number.POSITIVE_INFINITY;
        const bp = (b.opts.priority as number | undefined) ?? Number.POSITIVE_INFINITY;
        if (ap !== bp) return ap - bp;
        return a.sequence - b.sequence;
      });

    for (const worker of bucket.workers) {
      while (
        !worker.closed &&
        !worker.paused &&
        !bucket.paused &&
        worker.inFlight < worker.concurrency &&
        ready.length > 0
      ) {
        const rec = ready.shift()!;
        rec.state = "active";
        rec.processedOn = nowFn();
        worker.inFlight += 1;

        const job = wrapJob(bucket, rec);
        void Promise.resolve()
          .then(() => worker.processor(job))
          .then(
            () => {
              rec.attemptsMade += 1;
              rec.state = "completed";
              rec.finishedOn = nowFn();
            },
            (err: unknown) => {
              rec.attemptsMade += 1;
              rec.failedReason = err instanceof Error ? err.message : String(err);
              const maxAttempts = (rec.opts.attempts as number | undefined) ?? 1;
              const isUnrecoverable = err instanceof FakeBullUnrecoverableError || rec.discarded;
              if (!isUnrecoverable && rec.attemptsMade < maxAttempts) {
                const backoffOpt = rec.opts.backoff as
                  { type?: string; delay?: number } | undefined;
                const delay = backoffOpt?.delay ?? 0;
                rec.availableAt = nowFn() + delay;
                rec.sequence = ++seq;
                if (delay > 0) {
                  rec.state = "delayed";
                  scheduleFn(() => pump(bucket), delay);
                } else {
                  rec.state = "waiting";
                }
              } else {
                rec.state = "failed";
                rec.finishedOn = nowFn();
              }
            },
          )
          .finally(() => {
            worker.inFlight -= 1;
            pump(bucket);
          });
      }
    }
  };

  class FakeQueue implements BullMQQueueLike {
    readonly #bucket: QueueBucket;
    constructor(name: string, _opts?: Record<string, unknown>) {
      stats.queuesCreated += 1;
      this.#bucket = getBucket(name);
    }

    async add(
      name: string,
      data: unknown,
      opts: Record<string, unknown> = {},
    ): Promise<BullMQJobLike> {
      const id = String(opts.jobId ?? crypto.randomUUID());
      const existing = this.#bucket.jobs.get(id);
      if (existing) return wrapJob(this.#bucket, existing);
      const now = nowFn();
      const delay = typeof opts.delay === "number" ? opts.delay : 0;
      const rec: FakeBullJobRecord = {
        id,
        name,
        data,
        opts: { ...opts },
        state: delay > 0 ? "delayed" : "waiting",
        attemptsMade: 0,
        timestamp: now,
        discarded: false,
        availableAt: now + delay,
        sequence: ++seq,
      };
      this.#bucket.jobs.set(id, rec);
      if (delay > 0) {
        scheduleFn(() => pump(this.#bucket), delay);
      } else {
        pump(this.#bucket);
      }
      return wrapJob(this.#bucket, rec);
    }

    async addBulk(
      jobs: readonly {
        readonly name: string;
        readonly data: unknown;
        readonly opts?: Record<string, unknown>;
      }[],
    ): Promise<readonly BullMQJobLike[]> {
      const added: BullMQJobLike[] = [];
      for (const item of jobs) {
        added.push(await this.add(item.name, item.data, item.opts));
      }
      return added;
    }

    async getJob(id: string): Promise<BullMQJobLike | undefined> {
      const rec = this.#bucket.jobs.get(id);
      return rec ? wrapJob(this.#bucket, rec) : undefined;
    }

    async getFailed(start = 0, end = -1): Promise<readonly BullMQJobLike[]> {
      const failed = [...this.#bucket.jobs.values()]
        .filter((r) => r.state === "failed")
        .map((r) => wrapJob(this.#bucket, r));
      return end < 0 ? failed.slice(start) : failed.slice(start, end + 1);
    }

    async getJobCounts(): Promise<Record<string, number>> {
      const counts = { waiting: 0, delayed: 0, active: 0, completed: 0, failed: 0 };
      for (const rec of this.#bucket.jobs.values()) {
        counts[rec.state] += 1;
      }
      return counts;
    }

    async clean(_grace: number, limit: number, type = "failed"): Promise<readonly string[]> {
      const removed: string[] = [];
      for (const [id, rec] of this.#bucket.jobs.entries()) {
        if (removed.length >= limit) break;
        if (rec.state === type) {
          this.#bucket.jobs.delete(id);
          removed.push(id);
        }
      }
      return removed;
    }

    async isPaused(): Promise<boolean> {
      return this.#bucket.paused;
    }

    async pause(): Promise<void> {
      this.#bucket.paused = true;
    }

    async resume(): Promise<void> {
      this.#bucket.paused = false;
      pump(this.#bucket);
    }

    async close(): Promise<void> {
      stats.queuesClosed += 1;
    }
  }

  class FakeWorker implements BullMQWorkerLike {
    readonly #bucket: QueueBucket;
    readonly #runtime: FakeWorkerRuntime;
    constructor(
      name: string,
      processor: (job: BullMQJobLike) => Promise<unknown>,
      opts: Record<string, unknown> = {},
    ) {
      stats.workersCreated += 1;
      this.#bucket = getBucket(name);
      this.#runtime = {
        processor,
        concurrency: typeof opts.concurrency === "number" ? opts.concurrency : 1,
        inFlight: 0,
        paused: false,
        closed: false,
      };
      this.#bucket.workers.add(this.#runtime);
      pump(this.#bucket);
    }

    async pause(): Promise<void> {
      this.#runtime.paused = true;
    }

    resume(): void {
      this.#runtime.paused = false;
      pump(this.#bucket);
    }

    async close(): Promise<void> {
      if (this.#runtime.closed) return;
      this.#runtime.closed = true;
      this.#bucket.workers.delete(this.#runtime);
      stats.workersClosed += 1;
    }
  }

  return {
    module: {
      Queue: FakeQueue,
      Worker: FakeWorker,
      UnrecoverableError: FakeBullUnrecoverableError,
    },
    stats,
  };
}

// ============================================================================
// Fake RabbitMQ Broker（完整模拟 rabbitmq-client: Connection / Publisher / Consumer / acquire Channel）
// ============================================================================

interface FakeRabbitConsumerEntry {
  readonly props: RabbitConsumerPropsLike;
  readonly handler: (msg: RabbitAsyncMessageLike) => Promise<number | void> | number | void;
  readonly errorListeners: Array<(err: unknown) => void>;
  inFlight: number;
  closed: boolean;
}

interface FakeAmqpQueue {
  readonly name: string;
  readonly durable: boolean;
  readonly args: Record<string, unknown>;
  readonly messages: FakeAmqpStoredMessage[];
  readonly consumers: Set<FakeRabbitConsumerEntry>;
}

interface FakeAmqpStoredMessage {
  readonly body: unknown;
  readonly envelope: RabbitEnvelopeLike;
  readonly exchange: string;
  readonly routingKey: string;
  readonly priority: number;
  readonly seq: number;
}

interface FakeAmqpExchange {
  readonly name: string;
  readonly type: string;
  readonly args: Record<string, unknown>;
  readonly bindings: Array<{ readonly queue: string; readonly pattern: string }>;
}

export function createFakeAmqpBroker(clock?: QueueClock): {
  readonly rabbitmqClient: RabbitMQClientModuleLike;
  readonly connection: RabbitConnectionLike;
  readonly exchanges: Map<string, FakeAmqpExchange>;
  readonly queues: Map<string, FakeAmqpQueue>;
  readonly publishedCustom: Array<{
    readonly exchange: string;
    readonly routingKey: string;
    readonly envelope: RabbitEnvelopeLike;
  }>;
  readonly state: {
    prefetch: number;
    concurrency: number;
    confirm: boolean | undefined;
    publishMaxAttempts: number | undefined;
    acks: number;
    nacks: number;
    publishersCreated: number;
    publishersClosed: number;
    consumersCreated: number;
    consumersClosed: number;
    acquiredChannels: number;
    closedAcquiredChannels: number;
    connectionClosed: boolean;
    lastConnectionOptions: unknown;
  };
  emitConnectionError(error: unknown): void;
  emitConsumerError(error: unknown): void;
  injectRawMessage(queueName: string, body: unknown, envelope?: RabbitEnvelopeLike): void;
} {
  const scheduleFn = (cb: () => void, ms: number): void => {
    if (clock) {
      const h = clock.setTimeout(cb, ms);
      h.unref?.();
    } else {
      const t = setTimeout(cb, ms);
      t.unref?.();
    }
  };

  const exchanges = new Map<string, FakeAmqpExchange>();
  const queues = new Map<string, FakeAmqpQueue>();
  const publishedCustom: Array<{
    readonly exchange: string;
    readonly routingKey: string;
    readonly envelope: RabbitEnvelopeLike;
  }> = [];
  const state = {
    prefetch: 0,
    concurrency: 0,
    confirm: undefined as boolean | undefined,
    publishMaxAttempts: undefined as number | undefined,
    acks: 0,
    nacks: 0,
    publishersCreated: 0,
    publishersClosed: 0,
    consumersCreated: 0,
    consumersClosed: 0,
    acquiredChannels: 0,
    closedAcquiredChannels: 0,
    connectionClosed: false,
    lastConnectionOptions: undefined as unknown,
  };

  let deliveryTagSeq = 0;
  let msgSeq = 0;
  const connectionErrorListeners: Array<(err: unknown) => void> = [];
  const allConsumers = new Set<FakeRabbitConsumerEntry>();
  const unacked = new Map<
    number,
    { readonly queueName: string; readonly stored: FakeAmqpStoredMessage }
  >();

  const cloneBody = (body: unknown): unknown => {
    if (
      body instanceof Uint8Array ||
      typeof body === "string" ||
      body === null ||
      body === undefined
    ) {
      return body;
    }
    return JSON.parse(JSON.stringify(body));
  };

  const enqueueIntoQueue = (queueName: string, stored: FakeAmqpStoredMessage): void => {
    const q = queues.get(queueName);
    if (!q) return;

    // 处理 ttl-dlx 队列：消息带 expiration 时等待到期后通过该队列的 DLX 路由
    const exp = stored.envelope.expiration;
    if (
      typeof exp === "string" &&
      Number(exp) > 0 &&
      typeof q.args["x-dead-letter-exchange"] === "string"
    ) {
      const delay = Number(exp);
      q.messages.push(stored);
      scheduleFn(() => {
        const idx = q.messages.indexOf(stored);
        if (idx !== -1) q.messages.splice(idx, 1);
        const dlx = String(q.args["x-dead-letter-exchange"]);
        const dlk = String(q.args["x-dead-letter-routing-key"] ?? queueName);
        const forwarded: FakeAmqpStoredMessage = {
          ...stored,
          envelope: { ...stored.envelope, expiration: undefined },
          seq: ++msgSeq,
        };
        if (dlx === "") {
          enqueueIntoQueue(dlk, forwarded);
        } else {
          routeExchange(dlx, dlk, forwarded);
        }
      }, delay);
      return;
    }

    q.messages.push(stored);
    // 支持 x-max-priority：AMQP 优先级数值越大越靠前
    if (typeof q.args["x-max-priority"] === "number" && q.args["x-max-priority"] > 0) {
      q.messages.sort((a, b) =>
        b.priority !== a.priority ? b.priority - a.priority : a.seq - b.seq,
      );
    }
    dispatch(q);
  };

  const routeExchange = (
    exchangeName: string,
    routingKey: string,
    stored: FakeAmqpStoredMessage,
  ): void => {
    const ex = exchanges.get(exchangeName);
    if (!ex) return;
    const deliver = (): void => {
      for (const binding of ex.bindings) {
        if (binding.pattern === routingKey || binding.pattern === "#") {
          enqueueIntoQueue(binding.queue, { ...stored, seq: ++msgSeq });
        }
      }
    };
    const headers = stored.envelope.headers;
    if (
      ex.type === "x-delayed-message" &&
      typeof headers?.["x-delay"] === "number" &&
      headers["x-delay"] > 0
    ) {
      scheduleFn(deliver, headers["x-delay"]);
    } else {
      deliver();
    }
  };

  const settleDelivery = (tag: number, action: "ack" | "requeue" | "drop"): void => {
    const entry = unacked.get(tag);
    unacked.delete(tag);
    if (action === "ack") {
      state.acks += 1;
    } else {
      state.nacks += 1;
      if (entry) {
        const q = queues.get(entry.queueName);
        if (q) {
          if (action === "requeue") {
            q.messages.push({ ...entry.stored, seq: ++msgSeq });
          } else {
            const dlx = q.args["x-dead-letter-exchange"];
            const dlk = q.args["x-dead-letter-routing-key"];
            if (typeof dlx === "string" && dlx.length > 0) {
              routeExchange(dlx, typeof dlk === "string" ? dlk : q.name, entry.stored);
            }
          }
        }
      }
    }
    for (const candidate of queues.values()) {
      dispatch(candidate);
    }
  };

  const dispatch = (q: FakeAmqpQueue): void => {
    if (q.consumers.size === 0 || q.messages.length === 0) return;
    for (const consumer of q.consumers) {
      const limit = consumer.props.qos?.prefetchCount ?? consumer.props.concurrency ?? 1;
      while (!consumer.closed && q.messages.length > 0 && consumer.inFlight < limit) {
        const stored = q.messages.shift()!;
        const tag = ++deliveryTagSeq;
        unacked.set(tag, { queueName: q.name, stored });
        consumer.inFlight += 1;

        const msg: RabbitAsyncMessageLike = {
          body: cloneBody(stored.body),
          deliveryTag: tag,
          redelivered: false,
          exchange: stored.exchange,
          routingKey: stored.routingKey,
          ...(stored.envelope.messageId === undefined
            ? {}
            : { messageId: stored.envelope.messageId }),
          ...(stored.envelope.contentType === undefined
            ? {}
            : { contentType: stored.envelope.contentType }),
          ...(stored.envelope.priority === undefined ? {} : { priority: stored.envelope.priority }),
          ...(stored.envelope.expiration === undefined
            ? {}
            : { expiration: stored.envelope.expiration }),
          ...(stored.envelope.headers === undefined
            ? {}
            : { headers: { ...stored.envelope.headers } }),
        };

        void Promise.resolve()
          .then(() => consumer.handler(msg))
          .then(
            (status) => {
              if (status === RABBITMQ_CONSUMER_STATUS.DROP) {
                settleDelivery(tag, "drop");
              } else if (status === RABBITMQ_CONSUMER_STATUS.REQUEUE) {
                settleDelivery(tag, "requeue");
              } else {
                settleDelivery(tag, "ack");
              }
            },
            () => {
              settleDelivery(tag, consumer.props.requeue ? "requeue" : "drop");
            },
          )
          .finally(() => {
            consumer.inFlight = Math.max(0, consumer.inFlight - 1);
            dispatch(q);
          });
      }
    }
  };

  const ensureExchange = (
    name: string,
    type = "direct",
    args: Record<string, unknown> = {},
  ): void => {
    if (!exchanges.has(name)) {
      exchanges.set(name, { name, type, args: { ...args }, bindings: [] });
    }
  };

  const ensureQueue = (
    name: string,
    durable = false,
    args: Record<string, unknown> = {},
  ): FakeAmqpQueue => {
    let q = queues.get(name);
    if (!q) {
      q = { name, durable, args: { ...args }, messages: [], consumers: new Set() };
      queues.set(name, q);
    }
    return q;
  };

  const bindQueue = (queue: string, exchange: string, pattern = ""): void => {
    const ex = exchanges.get(exchange);
    if (ex && !ex.bindings.some((b) => b.queue === queue && b.pattern === pattern)) {
      ex.bindings.push({ queue, pattern });
    }
  };

  const connection: RabbitConnectionLike = {
    on(event, listener) {
      if (event === "error") connectionErrorListeners.push(listener);
      return connection;
    },
    async exchangeDeclare(params) {
      ensureExchange(params.exchange, params.type ?? "direct", params.arguments ?? {});
      return { exchange: params.exchange };
    },
    async queueDeclare(params) {
      const name = params.queue ?? "";
      if (params.passive) {
        const q = queues.get(name);
        return {
          queue: name,
          messageCount: q?.messages.length ?? 0,
          consumerCount: q?.consumers.size ?? 0,
        };
      }
      const q = ensureQueue(name, Boolean(params.durable), params.arguments ?? {});
      return { queue: name, messageCount: q.messages.length, consumerCount: q.consumers.size };
    },
    async queueBind(params) {
      bindQueue(params.queue ?? "", params.exchange, params.routingKey ?? "");
      return {};
    },
    async queuePurge(params) {
      const q = queues.get(params.queue);
      const count = q?.messages.length ?? 0;
      if (q) q.messages.length = 0;
      return { messageCount: count };
    },
    createPublisher(props: RabbitPublisherPropsLike = {}): RabbitPublisherLike {
      state.publishersCreated += 1;
      state.confirm = props.confirm;
      state.publishMaxAttempts = props.maxAttempts;
      return {
        async send(envelopeOrQueue, body) {
          const envelope: RabbitEnvelopeLike =
            typeof envelopeOrQueue === "string" ? { routingKey: envelopeOrQueue } : envelopeOrQueue;
          const exchange = envelope.exchange ?? "";
          const routingKey = envelope.routingKey ?? "";
          const priority = typeof envelope.priority === "number" ? envelope.priority : 0;
          const stored: FakeAmqpStoredMessage = {
            body: cloneBody(body),
            envelope: { ...envelope },
            exchange,
            routingKey,
            priority,
            seq: ++msgSeq,
          };
          if (exchange.length > 0) {
            publishedCustom.push({ exchange, routingKey, envelope: { ...envelope } });
            routeExchange(exchange, routingKey, stored);
          } else {
            enqueueIntoQueue(routingKey, stored);
          }
        },
        async close() {
          state.publishersClosed += 1;
        },
      };
    },
    createConsumer(props, handler): RabbitConsumerLike {
      state.consumersCreated += 1;
      state.prefetch = props.qos?.prefetchCount ?? state.prefetch;
      state.concurrency = props.concurrency ?? state.concurrency;

      for (const ex of props.exchanges ?? []) {
        ensureExchange(ex.exchange, ex.type ?? "direct", ex.arguments ?? {});
      }
      const q = ensureQueue(
        props.queue,
        Boolean(props.queueOptions?.durable),
        props.queueOptions?.arguments ?? {},
      );
      for (const b of props.queueBindings ?? []) {
        bindQueue(b.queue ?? props.queue, b.exchange, b.routingKey ?? "");
      }

      const entry: FakeRabbitConsumerEntry = {
        props,
        handler,
        errorListeners: [],
        inFlight: 0,
        closed: false,
      };
      q.consumers.add(entry);
      allConsumers.add(entry);
      dispatch(q);

      return {
        on(event, listener) {
          if (event === "error") entry.errorListeners.push(listener);
          return this;
        },
        async close() {
          if (entry.closed) return;
          entry.closed = true;
          q.consumers.delete(entry);
          allConsumers.delete(entry);
          state.consumersClosed += 1;
        },
      };
    },
    async acquire(): Promise<RabbitChannelLike> {
      state.acquiredChannels += 1;
      return {
        async basicGet(params) {
          const q = queues.get(params.queue);
          if (!q || q.messages.length === 0) return undefined;
          const stored = q.messages.shift()!;
          const tag = ++deliveryTagSeq;
          unacked.set(tag, { queueName: params.queue, stored });
          return {
            body: cloneBody(stored.body),
            deliveryTag: tag,
            redelivered: false,
            exchange: stored.exchange,
            routingKey: stored.routingKey,
            ...(stored.envelope.headers === undefined
              ? {}
              : { headers: { ...stored.envelope.headers } }),
          };
        },
        basicAck(params) {
          settleDelivery(params.deliveryTag, "ack");
        },
        basicNack(params) {
          settleDelivery(params.deliveryTag, params.requeue === false ? "drop" : "requeue");
        },
        async close() {
          state.closedAcquiredChannels += 1;
        },
      };
    },
    async close() {
      state.connectionClosed = true;
    },
  };

  class FakeRabbitConnection {
    constructor(options?: string | Record<string, unknown>) {
      state.lastConnectionOptions = options;
      return connection;
    }
  }

  const rabbitmqClient: RabbitMQClientModuleLike = {
    Connection: FakeRabbitConnection as unknown as RabbitMQClientModuleLike["Connection"],
    ConsumerStatus: RABBITMQ_CONSUMER_STATUS,
  };

  return {
    rabbitmqClient,
    connection,
    exchanges,
    queues,
    publishedCustom,
    state,
    emitConnectionError(error: unknown) {
      for (const listener of connectionErrorListeners) listener(error);
    },
    emitConsumerError(error: unknown) {
      for (const entry of allConsumers) {
        for (const listener of entry.errorListeners) listener(error);
      }
    },
    injectRawMessage(queueName: string, body: unknown, envelope: RabbitEnvelopeLike = {}) {
      enqueueIntoQueue(queueName, {
        body,
        envelope,
        exchange: "",
        routingKey: queueName,
        priority: 0,
        seq: ++msgSeq,
      });
    },
  };
}
