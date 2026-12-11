import { afterEach, expect, test } from "bun:test";
import {
  createCache,
  MemoryStore,
  type Cache,
  type CacheInvalidationMessage,
  type CacheStore,
  type CacheStoreSetOptions,
} from "../index.ts";
import { TestNotifier } from "./helpers.ts";

interface Gate {
  readonly entered: () => void;
  readonly enteredPromise: Promise<void>;
  readonly release: () => void;
}

interface WaitingGate extends Gate {
  readonly releasePromise: Promise<void>;
}

async function pass(gate: Gate | undefined, release: Promise<void>): Promise<void> {
  if (!gate) return;
  gate.entered();
  await release;
}

class GateStore implements CacheStore {
  readonly inner = new MemoryStore();
  getGate: WaitingGate | undefined;
  setGate: WaitingGate | undefined;
  getTtlGate: WaitingGate | undefined;
  delByPatternGate: WaitingGate | undefined;
  getTtlCalls = 0;

  seed(key: string, value: string, ttl = 0): Promise<void> {
    return this.inner.set(key, value, { ttl });
  }

  async get(key: string): Promise<string | undefined> {
    const value = await this.inner.get(key);
    if (this.getGate) await pass(this.getGate, this.getGate.releasePromise);
    return value;
  }
  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> {
    if (this.setGate) await pass(this.setGate, this.setGate.releasePromise);
    await this.inner.set(key, value, options);
  }
  async del(key: string): Promise<boolean> {
    return this.inner.del(key);
  }
  async has(key: string): Promise<boolean> {
    return this.inner.has(key);
  }
  async getTtl(key: string): Promise<number> {
    this.getTtlCalls++;
    if (this.getTtlGate) await pass(this.getTtlGate, this.getTtlGate.releasePromise);
    return this.inner.getTtl(key);
  }
  async delByPattern(pattern: string): Promise<number> {
    if (this.delByPatternGate)
      await pass(this.delByPatternGate, this.delByPatternGate.releasePromise);
    return this.inner.delByPattern(pattern);
  }
  async clear(): Promise<void> {
    await this.inner.clear();
  }
  async close(): Promise<void> {
    await this.inner.close();
  }
}

function gateStore(): GateStore {
  return new GateStore();
}

function gated(store: GateStore, kind: "get" | "set" | "getTtl" | "delByPattern"): WaitingGate {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const gate = {
    entered: entered.resolve,
    enteredPromise: entered.promise,
    release: released.resolve,
    releasePromise: released.promise,
  };
  if (kind === "get") store.getGate = gate;
  else if (kind === "set") store.setGate = gate;
  else if (kind === "getTtl") store.getTtlGate = gate;
  else store.delByPatternGate = gate;
  return gate;
}

const caches: Cache[] = [];
afterEach(async () => {
  for (const cache of caches.splice(0)) {
    try {
      await cache.close();
    } catch {
      /* already closed */
    }
  }
});

async function multiLevel() {
  const local = gateStore();
  const remote = gateStore();
  const notifier = new TestNotifier();
  const cache = await createCache({
    namespace: "app",
    local: { store: local, defaultTtl: 30 },
    remote: { store: remote },
    consistency: { notifier },
  });
  caches.push(cache);
  return { cache, local, remote, notifier };
}

test("delayed L2 backfill cannot overwrite a newer set", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);
  const gate = gated(remote, "get");

  const reading = cache.get("key");
  await gate.enteredPromise;
  await cache.set("key", "new");
  gate.release();

  expect(await reading).toBe("old");
  expect(await local.inner.has("app:key")).toBe(false);
  expect(await cache.get("key")).toBe("new");
});

test("delayed L2 backfill cannot resurrect a deleted key", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);
  const gate = gated(remote, "get");

  const reading = cache.get("key");
  await gate.enteredPromise;
  const deletion = cache.del("key");
  gate.release();

  expect(await reading).toBe("old");
  expect(await deletion).toBe(true);
  expect(await local.inner.has("app:key")).toBe(false);
  expect(await cache.get("key")).toBeUndefined();
});

test("delayed L2 backfill is discarded after pattern and clear invalidation", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);

  const patternGate = gated(remote, "get");
  const afterPattern = cache.get("key");
  await patternGate.enteredPromise;
  await cache.delByPattern("k*");
  patternGate.release();
  expect(await afterPattern).toBe("old");
  expect(await local.inner.has("app:key")).toBe(false);

  await remote.seed("app:key", JSON.stringify("old"), 100);
  const clearGate = gated(remote, "get");
  const afterClear = cache.get("key");
  await clearGate.enteredPromise;
  await cache.clear();
  clearGate.release();
  expect(await afterClear).toBe("old");
  expect(await local.inner.has("app:key")).toBe(false);
});

test("notifier invalidation wins against an in-flight backfill", async () => {
  const { cache, local, remote, notifier } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);
  const gate = gated(remote, "get");

  const reading = cache.get("key");
  await gate.enteredPromise;
  const message: CacheInvalidationMessage = {
    version: 1,
    id: "invalidate",
    namespace: "app",
    origin: "other-node",
    createdAt: Date.now(),
    keys: ["key"],
  };
  await notifier.publish(message);
  gate.release();

  expect(await reading).toBe("old");
  expect(await local.inner.has("app:key")).toBe(false);
});

test("getOrSet factory result cannot overwrite a newer explicit set", async () => {
  const local = gateStore();
  const cache = await createCache({ local: { store: local } });
  caches.push(cache);
  const factory = Promise.withResolvers<string>();

  const computed = cache.getOrSet("key", () => factory.promise);
  await Bun.sleep(0);
  await cache.set("key", "new");
  factory.resolve("old");

  expect(await computed).toBe("old");
  expect(await cache.get("key")).toBe("new");
});

test("getOrSet factory result is discarded after pattern invalidation", async () => {
  const local = gateStore();
  const cache = await createCache({ local: { store: local } });
  caches.push(cache);
  const factory = Promise.withResolvers<string>();

  const computed = cache.getOrSet("user:1", () => factory.promise);
  await Bun.sleep(0);
  await cache.delByPattern("user:*");
  factory.resolve("stale");

  expect(await computed).toBe("stale");
  expect(await cache.get("user:1")).toBeUndefined();
});

test("local write queue orders slow backfill before an explicit delete", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);
  const localSetGate = gated(local, "set");

  const reading = cache.get("key");
  await localSetGate.enteredPromise;
  const deletion = cache.del("key");
  localSetGate.release();

  expect(await reading).toBe("old");
  expect(await deletion).toBe(true);
  expect(await local.inner.has("app:key")).toBe(false);
});

test("backfill started during a set cannot cache the old remote value", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);
  const setGate = gated(remote, "set");

  const setting = cache.set("key", "new");
  await setGate.enteredPromise;
  const reading = cache.get("key");
  expect(await reading).toBe("old");
  expect(await local.inner.has("app:key")).toBe(false);

  setGate.release();
  await setting;
  expect(await local.inner.has("app:key")).toBe(false);
  expect(await cache.get("key")).toBe("new");
});

test("backfill started during a namespace clear is discarded", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("old"), 100);
  const clearGate = gated(remote, "delByPattern");

  const clearing = cache.clear();
  await clearGate.enteredPromise;
  const reading = cache.get("key");
  expect(await reading).toBe("old");
  expect(await local.inner.has("app:key")).toBe(false);

  clearGate.release();
  await clearing;
  expect(await local.inner.has("app:key")).toBe(false);
  expect(await cache.get("key")).toBeUndefined();
});

test("del or clear completing before getOrSet factory runs still caches the fresh post-delete result", async () => {
  const { cache, remote } = await multiLevel();
  const gate = gated(remote, "get");
  let factoryCalls = 0;

  const loading = cache.getOrSet("key", () => {
    factoryCalls++;
    return "fresh-after-delete";
  });
  await gate.enteredPromise;
  await cache.del("key");
  remote.getGate = undefined;
  gate.release();

  expect(await loading).toBe("fresh-after-delete");
  expect(factoryCalls).toBe(1);
  expect(await cache.get("key")).toBe("fresh-after-delete");

  // 并发 set 在预查 get 期间完成时，复查直接命中新值，既不重复执行 factory 也不覆盖新值。
  const setGate = gated(remote, "get");
  let skippedCalls = 0;
  const reading = cache.getOrSet("race-set", () => {
    skippedCalls++;
    return "stale-factory";
  });
  await setGate.enteredPromise;
  await cache.set("race-set", "winner");
  remote.getGate = undefined;
  setGate.release();

  expect(await reading).toBe("winner");
  expect(skippedCalls).toBe(0);
  expect(await cache.get("race-set")).toBe("winner");
});

test("mutations and remote invalidations forget in-flight singleflight promises for late callers", async () => {
  const { cache, notifier } = await multiLevel();

  // 1) set 摘除旧 singleflight，晚到调用不合并到旧 factory，立即拿到新值。
  const slow1 = Promise.withResolvers<string>();
  const first = cache.getOrSet("k1", () => slow1.promise);
  await Bun.sleep(0);
  await cache.set("k1", "updated");
  expect(await cache.getOrSet("k1", () => "unused")).toBe("updated");
  slow1.resolve("stale");
  expect(await first).toBe("stale");
  expect(await cache.get("k1")).toBe("updated");

  // 2) del 摘除旧 singleflight，晚到调用重新执行新 factory 而不合并到旧 promise。
  const slow2 = Promise.withResolvers<string>();
  const second = cache.getOrSet("k2", () => slow2.promise);
  await Bun.sleep(0);
  await cache.del("k2");
  expect(await cache.getOrSet("k2", () => "reloaded")).toBe("reloaded");
  slow2.resolve("stale-2");
  expect(await second).toBe("stale-2");
  expect(await cache.get("k2")).toBe("reloaded");

  // 3) 远端失效通知也会摘除旧 singleflight。
  const slow3 = Promise.withResolvers<string>();
  const third = cache.getOrSet("k3", () => slow3.promise);
  await Bun.sleep(0);
  await notifier.publish({
    version: 1,
    id: "remote-inv",
    namespace: "app",
    origin: "other-node",
    createdAt: Date.now(),
    keys: ["k3"],
  });
  expect(await cache.getOrSet("k3", () => "fresh-3")).toBe("fresh-3");
  slow3.resolve("stale-3");
  expect(await third).toBe("stale-3");
  expect(await cache.get("k3")).toBe("fresh-3");

  // 4) mset / mdel 同样隔离旧 singleflight 与陈旧回写。
  const slow4 = Promise.withResolvers<string>();
  const fourth = cache.getOrSet("k4", () => slow4.promise);
  await Bun.sleep(0);
  await cache.mset([["k4", "batch-new"]]);
  expect(await cache.getOrSet("k4", () => "unused")).toBe("batch-new");
  slow4.resolve("stale-4");
  expect(await fourth).toBe("stale-4");
  expect(await cache.get("k4")).toBe("batch-new");
});

test("invalid set inputs do not bump key epochs and do not cancel in-flight L2 backfill", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:key", JSON.stringify("valid"), 1_000);
  const gate = gated(remote, "get");

  const reading = cache.get("key");
  await gate.enteredPromise;

  await expect(cache.set("key", undefined as never)).rejects.toThrow();
  const circular: { self?: typeof circular } = {};
  circular.self = circular;
  await expect(cache.set("key", circular)).rejects.toThrow();

  remote.getGate = undefined;
  gate.release();

  expect(await reading).toBe("valid");
  expect(await local.inner.has("app:key")).toBe(true);
});

test("L2 backfill skips remote.getTtl() when already invalidated and accounts for elapsed time", async () => {
  const { cache, local, remote } = await multiLevel();
  await remote.seed("app:skip", JSON.stringify("old"), 100);
  const getGate = gated(remote, "get");
  const reading = cache.get("skip");
  await getGate.enteredPromise;
  await cache.del("skip");
  remote.getGate = undefined;
  getGate.release();
  expect(await reading).toBe("old");
  expect(remote.getTtlCalls).toBe(0);

  // 若 remote.getTtl() 耗时已超过剩余 TTL，不得把剩余时间扣成 0（永不过期），应直接跳过回填。
  await remote.seed("app:expire-in-flight", JSON.stringify("ephemeral"), 15);
  const ttlGate = gated(remote, "getTtl");
  const slowRead = cache.get("expire-in-flight");
  await ttlGate.enteredPromise;
  await Bun.sleep(25);
  remote.getTtlGate = undefined;
  ttlGate.release();
  expect(await slowRead).toBe("ephemeral");
  expect(await local.inner.has("app:expire-in-flight")).toBe(false);
});

test("close() guards in-flight backfill, in-flight getOrSet, async serializer and late reconnect", async () => {
  const { cache, local, remote, notifier } = await multiLevel();
  // 1) factory 已开始执行后关闭缓存：仍返回 factory 结果，不向已关闭缓存写回。
  const factory = Promise.withResolvers<string>();
  const computing = cache.getOrSet("in-factory", () => factory.promise);
  await Bun.sleep(0);

  // 2) L2 回填与另一个 getOrSet 的预查 get 在途期间关闭缓存：不抛出已关闭异常且不写入 L1。
  await remote.seed("app:k", JSON.stringify("v"), 500);
  const gate = gated(remote, "get");
  const reading = cache.get("k");
  await gate.enteredPromise;
  const preFactory = cache.getOrSet("pre-factory", () => "after-close");
  await Bun.sleep(0);

  await cache.close();
  remote.getGate = undefined;
  gate.release();
  factory.resolve("computed");

  expect(await reading).toBe("v");
  expect(await computing).toBe("computed");
  expect(await preFactory).toBe("after-close");
  expect(await local.inner.has("app:k")).toBe(false);
  expect(await local.inner.has("app:in-factory")).toBe(false);
  expect(await local.inner.has("app:pre-factory")).toBe(false);

  // 关闭后再触发重连或失效消息应被安全忽略。
  await notifier.triggerReconnect();
  await notifier.publish({
    version: 1,
    id: "after-close",
    namespace: "app",
    origin: "other",
    createdAt: Date.now(),
    clear: true,
  });

  // 异步序列化期间关闭应拒绝写入。
  const serializeGate = Promise.withResolvers<string>();
  const asyncCache = await createCache({
    serializer: {
      serialize: () => serializeGate.promise,
      deserialize: <T>(raw: string) => JSON.parse(raw) as T,
    },
  });
  caches.push(asyncCache);
  const setting = asyncCache.set("a", 1);
  await Bun.sleep(0);
  await asyncCache.close();
  serializeGate.resolve("1");
  await expect(setting).rejects.toThrow("Cache is closed.");
});

test("getOrSet L1 fast path coalesces concurrent misses, skips L1 for waiters and respects concurrent sets", async () => {
  const local = gateStore();
  const cache = await createCache({ local: { store: local } });
  caches.push(cache);

  // 1) 正在回源时到达的晚到并发调用直接通过 singleflight.has(target) 合并，不重复读 L1 也不重复执行 factory。
  const factoryGate = Promise.withResolvers<string>();
  let factoryCalls = 0;
  let localGets = 0;
  const origGet = local.get.bind(local);
  local.get = (k) => {
    localGets++;
    return origGet(k);
  };

  const first = cache.getOrSet("hot", () => {
    factoryCalls++;
    return factoryGate.promise;
  });
  await Bun.sleep(0);
  const getsBeforeWaiter = localGets;
  const waiter = cache.getOrSet("hot", () => {
    factoryCalls++;
    return "should-not-run";
  });
  expect(localGets).toBe(getsBeforeWaiter);
  factoryGate.resolve("computed");
  expect(await Promise.all([first, waiter])).toEqual(["computed", "computed"]);
  expect(factoryCalls).toBe(1);

  // 2) 回填后再次调用走 L1 快路径直接命中，不进入 factory。
  expect(
    await cache.getOrSet("hot", () => {
      factoryCalls++;
      return "unused";
    }),
  ).toBe("computed");
  expect(factoryCalls).toBe(1);

  // 3) L1 预查未命中期间若有并发 set 完成，进入 singleflight 后会检测到变更序号并重读命中新值，不执行 factory。
  const getGate = gated(local, "get");
  let skippedFactory = 0;
  const racing = cache.getOrSet("race-local", () => {
    skippedFactory++;
    return "stale";
  });
  await getGate.enteredPromise;
  local.getGate = undefined;
  await cache.set("race-local", "winner");
  getGate.release();

  expect(await racing).toBe("winner");
  expect(skippedFactory).toBe(0);
  expect(await cache.get("race-local")).toBe("winner");
});
