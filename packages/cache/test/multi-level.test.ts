import { afterEach, expect, test } from "bun:test";
import {
  CacheNotifierError,
  CacheStoreError,
  CacheConfigurationError,
  createCache,
  MemoryStore,
  type Cache,
  type CacheFailureOptions,
  type CacheInvalidationMessage,
  type CacheStore,
  type CacheStoreSetEntry,
  type CacheStoreValueWithTtl,
} from "../index.ts";
import { captureLogger, TestNotifier, TestStore } from "./helpers.ts";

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

interface NodeOptions {
  readonly failures?: CacheFailureOptions;
  readonly localTtl?: number;
  readonly logger?: ReturnType<typeof captureLogger>["logger"];
  readonly notifier?: TestNotifier;
  readonly local1?: TestStore;
  readonly local2?: TestStore;
}

async function nodes(options: NodeOptions = {}) {
  let now = 0;
  const clock = () => now;
  const remote = new TestStore({ clock });
  const notifier = options.notifier ?? new TestNotifier();
  const local1 = options.local1 ?? new TestStore({ clock });
  const local2 = options.local2 ?? new TestStore({ clock });
  const base = {
    namespace: "app",
    local: { defaultTtl: options.localTtl ?? 30 },
    remote: { store: remote },
    consistency: { notifier },
    failures: options.failures,
    logger: options.logger,
  } as const;
  const c1 = await createCache({ ...base, local: { ...base.local, store: local1 } });
  const c2 = await createCache({ ...base, local: { ...base.local, store: local2 } });
  caches.push(c1, c2);
  return {
    c1,
    c2,
    remote,
    notifier,
    local1,
    local2,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("L2 hits backfill L1 with bounded TTL and L1 hits skip L2", async () => {
  const { c1, remote, local1, advance } = await nodes();
  await remote.inner.set("app:key", JSON.stringify({ value: 1 }), { ttl: 100 });
  remote.resetCalls();

  expect(await c1.get("key")).toEqual({ value: 1 });
  expect(remote.calls.get).toBe(2);
  expect(await local1.inner.getTtl("app:key")).toBe(30);

  await c1.get("key");
  expect(remote.calls.get).toBe(2);

  advance(40);
  expect(await local1.inner.has("app:key")).toBe(false);
  expect(await c1.get("key")).toEqual({ value: 1 });
  expect(remote.calls.get).toBe(4);
  expect(await local1.inner.getTtl("app:key")).toBe(30);

  await remote.inner.set("app:short", JSON.stringify("x"), { ttl: 5 });
  advance(1);
  expect(await c1.get("short")).toBe("x");
  expect(await local1.inner.getTtl("app:short")).toBeGreaterThan(0);
  expect(await local1.inner.getTtl("app:short")).toBeLessThanOrEqual(4);

  await remote.inner.set("app:forever", JSON.stringify("x"), { ttl: 0 });
  expect(await c1.get("forever")).toBe("x");
  expect(await local1.inner.getTtl("app:forever")).toBe(30);
});

test("L2 misses do not create L1 entries and local remaining TTL is not used as authority", async () => {
  const { c1, c2, remote, local2 } = await nodes();
  expect(await c1.get("missing")).toBeUndefined();
  expect(await c2.get("missing")).toBeUndefined();

  await remote.inner.set("app:key", JSON.stringify("value"), { ttl: 100 });
  c2.get("key");
  await Bun.sleep(1);
  const ttl = await c2.getTtl("key");
  expect(ttl).toBeGreaterThan(90);
  expect(ttl).toBeLessThanOrEqual(100);
  expect(await local2.inner.has("app:key")).toBe(true);

  await remote.inner.del("app:key");
  expect(await c2.getTtl("key")).toBe(0);
});

test("multi-level set/del invalidate local replicas and publish invalidation", async () => {
  const { c1, c2, remote, notifier, local1, local2 } = await nodes();

  await c1.set("key", { version: 1 });
  expect(await remote.inner.get("app:key")).toBe(JSON.stringify({ version: 1 }));
  expect(await local1.inner.has("app:key")).toBe(false);

  expect(await c2.get("key")).toEqual({ version: 1 });
  expect(await local2.inner.has("app:key")).toBe(true);
  const before = notifier.published.length;

  await c1.set("key", { version: 2 });
  expect(notifier.published.length).toBe(before + 1);
  expect(await local2.inner.has("app:key")).toBe(false);
  expect(await c2.get("key")).toEqual({ version: 2 });

  expect(await c1.del("key")).toBe(true);
  expect(await remote.inner.has("app:key")).toBe(false);
  expect(await local2.inner.has("app:key")).toBe(false);
  expect(await c1.del("key")).toBe(false);
});

test("self invalidation messages are ignored while other nodes react", async () => {
  const { c1, c2, remote, notifier, local1, local2 } = await nodes();
  await c1.set("seed", 1);
  const message = notifier.published.at(-1);
  expect(message).toBeDefined();

  await remote.inner.set("app:key", JSON.stringify("v1"), { ttl: 0 });
  await c1.get("key");
  await c2.get("key");
  expect(await local1.inner.has("app:key")).toBe(true);
  expect(await local2.inner.has("app:key")).toBe(true);

  await notifier.publish({
    version: 1,
    id: message!.id,
    namespace: message!.namespace,
    origin: message!.origin,
    createdAt: message!.createdAt,
    keys: ["key"],
  });
  expect(await local1.inner.has("app:key")).toBe(true);
  expect(await local2.inner.has("app:key")).toBe(false);
});

test("pattern delete and clear stay inside the namespace and propagate", async () => {
  const { c1, c2, remote, local2 } = await nodes();
  await c1.set("user:1", 1);
  await c1.set("user:2", 2);
  await c1.set("other:1", 3);
  await c2.get("user:1");
  await c2.get("other:1");

  expect(await c1.delByPattern("user:*")).toBe(2);
  expect(await remote.inner.has("app:user:1")).toBe(false);
  expect(await remote.inner.has("app:other:1")).toBe(true);
  expect(await local2.inner.has("app:user:1")).toBe(false);
  expect(await local2.inner.has("app:other:1")).toBe(true);

  await remote.inner.set("outside:key", "keep");
  await local2.inner.set("outside:local", "keep");
  await c1.clear();
  expect(await remote.inner.has("app:other:1")).toBe(false);
  expect(await local2.inner.has("app:other:1")).toBe(false);
  expect(await remote.inner.get("outside:key")).toBe("keep");
  expect(await local2.inner.get("outside:local")).toBe("keep");
});

test("getKeys uses the remote store as the authoritative namespace source", async () => {
  const { c1, remote, local1, local2 } = await nodes();
  await remote.inner.set("app:remote:1", "1");
  await remote.inner.set("app:remote:2", "2");
  await remote.inner.set("outside:key", "x");
  await local1.inner.set("app:local-only", "stale");
  await local2.inner.set("app:another-local", "stale");

  expect((await c1.getKeys()).sort()).toEqual(["remote:1", "remote:2"]);
  expect((await c1.getKeysByPattern("remote:?")).sort()).toEqual(["remote:1", "remote:2"]);
  expect(await c1.getKeysByPattern("local*")).toEqual([]);

  Object.defineProperty(remote, "keys", { value: undefined });
  await expect(c1.getKeys()).rejects.toBeInstanceOf(CacheConfigurationError);
});

test("clear without namespace calls store.clear", async () => {
  const local = new TestStore();
  const remote = new TestStore();
  const instance = await createCache({ local: { store: local }, remote: { store: remote } });
  caches.push(instance);
  await instance.set("key", 1);
  await instance.clear();
  expect(local.calls.clear).toBe(1);
  expect(remote.calls.clear).toBe(1);
});

test("has and TTL read policies handle local and remote failures", async () => {
  const { c1, c2, remote, local1, local2 } = await nodes({ failures: { onReadError: "miss" } });
  await remote.inner.set("app:key", JSON.stringify("value"), { ttl: 100 });
  expect(await c2.has("key")).toBe(true);
  expect(await c1.getTtl("key")).toBeGreaterThan(0);

  local1.failures.set("has", new Error("l1 has"));
  local1.failures.set("getTtl", new Error("l1 ttl"));
  local1.failures.set("get", new Error("l1 get"));
  expect(await c1.has("key")).toBe(true);
  expect(await c1.getTtl("key")).toBeGreaterThan(0);
  expect(await c1.get("key")).toBe("value");

  local2.failures.set("get", new Error("l1 get"));
  remote.failures.set("get", new Error("l2 get"));
  expect(await c2.get("key")).toBeUndefined();
  remote.failures.set("has", new Error("l2 has"));
  expect(await c2.has("key")).toBe(false);
  remote.failures.set("getTtl", new Error("l2 ttl"));
  expect(await c2.getTtl("key")).toBe(0);

  const strictLogger = captureLogger();
  const strict = await nodes({ logger: strictLogger.logger });
  await strict.remote.inner.set("app:key", JSON.stringify("value"));
  strict.local1.failures.set("get", new Error("l1 get"));
  await expect(strict.c1.get("key")).rejects.toBeInstanceOf(CacheStoreError);
  strict.local1.failures.delete("get");
  strict.remote.failures.set("get", new Error("l2 get"));
  await expect(strict.c1.get("key")).rejects.toBeInstanceOf(CacheStoreError);
  strict.remote.failures.delete("get");
  strict.remote.failures.set("getTtl", new Error("l2 ttl"));
  await expect(strict.c1.getTtl("key")).rejects.toBeInstanceOf(CacheStoreError);
  // L2→L1 回填阶段 remote.getTtl() 失败不应导致已经成功的 cache.get() 报错，应记录日志并跳过 L1 回填。
  expect(await strict.c1.get("key")).toBe("value");
  expect(await strict.local1.inner.has("app:key")).toBe(false);
  expect(
    strictLogger.logs.some(
      (log) => log.level === "error" && log.message.includes("backfill TTL read failed"),
    ),
  ).toBe(true);
});

test("write, delete, pattern and clear failures follow explicit policies", async () => {
  const { logger, logs } = captureLogger();
  const { c1, remote, local1, notifier } = await nodes({ logger });

  remote.failures.set("set", new Error("remote set"));
  await expect(c1.set("key", 1)).rejects.toBeInstanceOf(CacheStoreError);
  expect(notifier.published).toHaveLength(0);

  remote.failures.delete("set");
  local1.failures.set("del", new Error("local invalidate"));
  await c1.set("key", 1);
  expect(
    logs.some((log) => log.level === "error" && log.message.includes("L1 invalidation failed")),
  ).toBe(true);
  local1.failures.delete("del");

  notifier.failPublish = new Error("publish");
  await c1.set("logged", 1);
  expect(logs.some((log) => log.level === "error" && log.message.includes("publish failed"))).toBe(
    true,
  );

  const strict = await nodes({ failures: { onNotifyError: "throw" } });
  strict.notifier.failPublish = new Error("publish");
  await expect(strict.c1.set("key", 1)).rejects.toBeInstanceOf(CacheNotifierError);
  expect(await strict.remote.inner.has("app:key")).toBe(true);

  local1.failures.set("del", new Error("local del"));
  await expect(c1.del("key")).resolves.toBe(true);
  local1.failures.delete("del");

  remote.failures.set("del", new Error("remote del"));
  await expect(c1.del("key")).rejects.toBeInstanceOf(CacheStoreError);
  remote.failures.delete("del");

  local1.failures.set("delByPattern", new Error("local pattern delete"));
  await expect(c1.delByPattern("key*")).resolves.toBe(0);
  local1.failures.delete("delByPattern");

  remote.failures.set("delByPattern", new Error("remote pattern"));
  await expect(c1.delByPattern("key*")).rejects.toBeInstanceOf(CacheStoreError);
  remote.failures.delete("delByPattern");

  remote.failures.set("clear", new Error("remote clear"));
  const noNamespace = await createCache({
    local: { store: new TestStore() },
    remote: { store: remote },
  });
  caches.push(noNamespace);
  await expect(noNamespace.clear()).rejects.toBeInstanceOf(CacheStoreError);
});

test("L1 backfill and local multi-level failures are logged without breaking reads", async () => {
  const { logger, logs } = captureLogger();
  const { c1, remote, local1 } = await nodes({ logger });
  await remote.inner.set("app:key", JSON.stringify("value"), { ttl: 100 });
  local1.failures.set("set", new Error("backfill"));
  expect(await c1.get("key")).toBe("value");
  expect(logs.some((log) => log.message.includes("L1 backfill failed"))).toBe(true);

  local1.failures.set("delByPattern", new Error("local pattern"));
  remote.resetCalls();
  await c1.clear();
  expect(logs.some((log) => log.level === "error" && log.message.includes("clear failed"))).toBe(
    true,
  );
});

test("notifier reconnect and invalidation messages clear only matching L1 data", async () => {
  const { c2, remote, notifier, local2 } = await nodes();
  await remote.inner.set("app:k1", JSON.stringify("1"), { ttl: 0 });
  await remote.inner.set("app:k2", JSON.stringify("2"), { ttl: 0 });
  await c2.get("k1");
  await c2.get("k2");

  await notifier.triggerReconnect();
  expect(await local2.inner.has("app:k1")).toBe(false);

  await c2.get("k1");
  await c2.get("k2");
  const base = {
    version: 1,
    id: "id",
    namespace: "app",
    origin: "other",
    createdAt: Date.now(),
  } as const;
  await notifier.publish({ ...base, keys: ["k1"] });
  expect(await local2.inner.has("app:k1")).toBe(false);
  expect(await local2.inner.has("app:k2")).toBe(true);

  await c2.get("k1");
  await notifier.publish({ ...base, pattern: "k?" });
  expect(await local2.inner.has("app:k1")).toBe(false);
  expect(await local2.inner.has("app:k2")).toBe(false);

  await c2.get("k1");
  await notifier.publish({ ...base, clear: true });
  expect(await local2.inner.has("app:k1")).toBe(false);
});

test("invalid or failing invalidation messages safely clear L1", async () => {
  const { logger, logs } = captureLogger();
  const { c2, remote, notifier, local2 } = await nodes({ logger });
  await remote.inner.set("app:k", JSON.stringify("1"), { ttl: 0 });

  const invalidMessages: unknown[] = [
    null,
    { version: 2, id: "x", namespace: "app", origin: "other", createdAt: 0, clear: true },
    { version: 1, id: "x", namespace: "app", origin: "other", createdAt: 0 },
    { version: 1, id: "", namespace: "app", origin: "other", createdAt: 0, clear: true },
    { version: 1, id: "x", namespace: "app", origin: "", createdAt: 0, clear: true },
    { version: 1, id: "x", namespace: "app", origin: "other", createdAt: Number.NaN, clear: true },
    { version: 1, id: "x", namespace: "app", origin: "other", createdAt: 0, keys: [] },
    { version: 1, id: "x", namespace: "app", origin: "other", createdAt: 0, keys: [""] },
    {
      version: 1,
      id: "x",
      namespace: "app",
      origin: "other",
      createdAt: 0,
      keys: ["k"],
      pattern: "*",
    },
    { version: 1, id: "x", namespace: "app", origin: "other", createdAt: 0, pattern: "" },
    { version: 1, id: "x", namespace: "app", origin: "other", createdAt: 0, clear: false },
    {
      version: 1,
      id: "x",
      namespace: "app",
      origin: "other",
      createdAt: 0,
      clear: true,
      keys: "bad",
    },
    {
      version: 1,
      id: "x",
      namespace: "app",
      origin: "other",
      createdAt: 0,
      keys: ["k"],
      pattern: 123,
    },
    { version: 1, id: "x", origin: "other", createdAt: 0, clear: true },
  ];

  for (const message of invalidMessages) {
    await c2.get("k");
    expect(await local2.inner.has("app:k")).toBe(true);
    await notifier.publish(message as never);
    expect(await local2.inner.has("app:k")).toBe(false);
  }
  expect(logs.some((log) => log.message.includes("invalid invalidation message"))).toBe(true);

  await c2.get("k");
  await notifier.publish({
    version: 1,
    id: "x",
    namespace: "other",
    origin: "x",
    createdAt: 0,
    clear: true,
  } as never);
  expect(await local2.inner.has("app:k")).toBe(true);

  local2.failures.set("delByPattern", new Error("pattern failure"));
  await notifier.publish({
    version: 1,
    id: "x",
    namespace: "app",
    origin: "other",
    createdAt: 0,
    pattern: "*",
  });
  expect(logs.some((log) => log.message.includes("invalidation handling failed"))).toBe(true);
  expect(logs.some((log) => log.message.includes("failed to clear L1"))).toBe(true);
});

test("notifier subscription/reconnect failures and close errors are reported", async () => {
  const failSubscribe = new TestNotifier();
  failSubscribe.failSubscribe = new Error("subscribe failed");
  const local = new TestStore();
  await expect(
    createCache({
      local: { store: local },
      remote: { store: new TestStore() },
      consistency: { notifier: failSubscribe },
    }),
  ).rejects.toBeInstanceOf(CacheNotifierError);
  expect(local.closeCalled).toBe(false);

  const failReconnect = new TestNotifier();
  failReconnect.failReconnectRegistration = new Error("reconnect failed");
  const reconnectLocal = new TestStore();
  await expect(
    createCache({
      local: { store: reconnectLocal },
      remote: { store: new TestStore() },
      consistency: { notifier: failReconnect },
    }),
  ).rejects.toBeInstanceOf(CacheNotifierError);
  expect(failReconnect.unsubscribeCalls).toBe(1);

  const notifier = new TestNotifier();
  const instance = await createCache({
    local: { store: new TestStore() },
    remote: { store: new TestStore() },
    consistency: { notifier },
  });
  notifier.failUnsubscribe = new Error("unsubscribe failed");
  await expect(instance.close()).rejects.toBeInstanceOf(AggregateError);
  await expect(instance.close()).rejects.toBeInstanceOf(AggregateError);
  expect(notifier.closeCalled).toBe(false);
});

test("remote-only caches publish but do not subscribe, and no-notifier mode warns", async () => {
  const notifier = new TestNotifier();
  const remote = new TestStore();
  const instance = await createCache({
    local: { enabled: false },
    remote: { store: remote },
    consistency: { notifier },
  });
  caches.push(instance);
  await instance.set("key", 1);
  expect(notifier.subscribeCalls).toBe(0);
  expect(notifier.publishCalls).toBe(1);
  expect(await instance.get("key")).toBe(1);

  const { logger, logs } = captureLogger();
  const warning = await createCache({
    local: { store: new TestStore() },
    remote: { store: new TestStore() },
    logger,
  });
  caches.push(warning);
  expect(logs.some((log) => log.level === "warn" && log.message.includes("no notifier"))).toBe(
    true,
  );
});

test("local-only clear error and remote-only configuration errors stay explicit", async () => {
  const local = new TestStore();
  const instance = await createCache({ local: { store: local } });
  caches.push(instance);
  local.failures.set("clear", new Error("clear failed"));
  await expect(instance.clear()).rejects.toBeInstanceOf(CacheStoreError);

  await expect(createCache({ local: { enabled: false } })).rejects.toBeInstanceOf(
    CacheConfigurationError,
  );
  await expect(
    createCache({ local: { enabled: false }, consistency: { localTtl: 10 } }),
  ).rejects.toBeInstanceOf(CacheConfigurationError);
});

test("namespaced pattern messages with no local match are harmless", async () => {
  const { c2, notifier } = await nodes();
  await notifier.publish({
    version: 1,
    id: "id",
    namespace: "app",
    origin: "other",
    createdAt: Date.now(),
    pattern: "none:*",
  } satisfies CacheInvalidationMessage);
  expect(await c2.has("nothing")).toBe(false);
});

test("multi-level mget, mset and mdel coordinate L1/L2, batch invalidations and chunk over 1024 keys", async () => {
  const { logger, logs } = captureLogger();
  const { c1, c2, remote, notifier, local1, local2 } = await nodes({ logger });

  // mset 写入 L2、清本节点 L1，并仅发送 1 条包含全部 Key 的失效消息。
  const publishedBefore = notifier.published.length;
  await c1.mset(
    [
      ["k1", "v1"],
      ["k2", "v2"],
      ["k3", "v3"],
    ],
    { ttl: 100 },
  );
  expect(notifier.published.length).toBe(publishedBefore + 1);
  expect(notifier.published.at(-1)?.keys).toEqual(["k1", "k2", "k3"]);
  expect(await local1.inner.has("app:k1")).toBe(false);

  // c2 先命中 k1 到 L1，再 mget(["k1", "k2", "missing"])：k1 走 L1，k2 走 L2 并回填 L1。
  expect(await c2.get("k1")).toBe("v1");
  remote.resetCalls();
  const fetched = await c2.mget<string>(["k1", "k2", "missing"]);
  expect([...fetched.entries()]).toEqual([
    ["k1", "v1"],
    ["k2", "v2"],
  ]);
  expect(remote.calls.get).toBe(3); // k2 和 missing 初读，k2 回填前复查
  expect(await local2.inner.has("app:k2")).toBe(true);

  // c1 mdel 批量删除并发送 1 条批量失效消息，c2 的 L1 同步失效。
  const delBefore = notifier.published.length;
  expect(await c1.mdel(["k1", "k2", "missing"])).toBe(2);
  expect(notifier.published.length).toBe(delBefore + 1);
  expect(notifier.published.at(-1)?.keys).toEqual(["k1", "k2", "missing"]);
  expect(await local2.inner.has("app:k1")).toBe(false);
  expect(await local2.inner.has("app:k2")).toBe(false);

  // 多级模式 L1 失败记录日志，L2 失败抛 CacheStoreError。
  local1.failures.set("del", new Error("l1 batch del"));
  await c1.mset([["k4", 4]]);
  expect(await c1.mdel(["k4"])).toBe(1);
  expect(logs.some((log) => log.message.includes("L1 invalidation failed"))).toBe(true);
  expect(logs.some((log) => log.message.includes("L1 delete failed"))).toBe(true);
  local1.failures.delete("del");

  remote.failures.set("set", new Error("remote mset"));
  await expect(c1.mset([["k5", 5]])).rejects.toBeInstanceOf(CacheStoreError);
  remote.failures.delete("set");

  remote.failures.set("del", new Error("remote mdel"));
  await expect(c1.mdel(["k3"])).rejects.toBeInstanceOf(CacheStoreError);
  remote.failures.delete("del");

  // 超过 1024 个 Key 的批量写入按 1024 上限分片广播，接收方全部视为合法消息。
  const bigEntries: Array<[string, number]> = Array.from({ length: 1_030 }, (_, i) => [
    `bulk:${i}`,
    i,
  ]);
  const chunkStart = notifier.published.length;
  await c1.mset(bigEntries);
  expect(notifier.published.length - chunkStart).toBe(2);
  expect(notifier.published[chunkStart]?.keys?.length).toBe(1_024);
  expect(notifier.published[chunkStart + 1]?.keys?.length).toBe(6);

  // remote-only 模式下 mget 也正常工作。
  const remoteOnly = await createCache({
    local: { enabled: false },
    remote: { store: remote },
    namespace: "app",
  });
  caches.push(remoteOnly);
  const roMap = await remoteOnly.mget<number>(["bulk:0", "bulk:1029", "absent"]);
  expect([...roMap.entries()]).toEqual([
    ["bulk:0", 0],
    ["bulk:1029", 1029],
  ]);
});

test("notifier returning non-function from subscribe() or onReconnect() fails and rolls back", async () => {
  await expect(
    createCache({
      local: { store: new TestStore() },
      remote: { store: new TestStore() },
      consistency: {
        notifier: {
          publish: async () => {},
          subscribe: async () => "not-a-fn" as never,
        },
      },
    }),
  ).rejects.toBeInstanceOf(CacheNotifierError);

  let unsubscribed = 0;
  await expect(
    createCache({
      local: { store: new TestStore() },
      remote: { store: new TestStore() },
      consistency: {
        notifier: {
          publish: async () => {},
          subscribe: async () => () => {
            unsubscribed++;
          },
          onReconnect: () => "not-a-fn" as never,
        },
      },
    }),
  ).rejects.toBeInstanceOf(CacheNotifierError);
  expect(unsubscribed).toBe(1);
});

test("L2 hit uses single-RPC getWithTtl when supported by remote store", async () => {
  const now = 0;
  const local = new MemoryStore({ clock: () => now });
  const remoteInner = new MemoryStore({ clock: () => now });
  const counts = { get: 0, getTtl: 0, getWithTtl: 0 };
  let override: ((key: string) => Promise<unknown>) | undefined;
  const remote: CacheStore = {
    get: (k) => {
      counts.get++;
      return remoteInner.get(k);
    },
    getWithTtl: (k) => {
      counts.getWithTtl++;
      if (override) return override(k) as Promise<CacheStoreValueWithTtl | undefined>;
      return remoteInner.getWithTtl(k);
    },
    set: (k, v, o) => remoteInner.set(k, v, o),
    del: (k) => remoteInner.del(k),
    has: (k) => remoteInner.has(k),
    getTtl: (k) => {
      counts.getTtl++;
      return remoteInner.getTtl(k);
    },
    delByPattern: (p) => remoteInner.delByPattern(p),
    clear: () => remoteInner.clear(),
  };

  const instance = await createCache({
    namespace: "app",
    local: { store: local, defaultTtl: 30 },
    remote: { store: remote },
  });
  caches.push(instance);

  // L2 命中：仅 1 次 getWithTtl RPC，不触发 get 或 getTtl，并按 min(localTtl, remaining) 回填 L1。
  await remoteInner.set("app:k1", JSON.stringify({ ok: 1 }), { ttl: 100 });
  expect(await instance.get("k1")).toEqual({ ok: 1 });
  expect(counts).toEqual({ get: 0, getTtl: 0, getWithTtl: 1 });
  expect(await local.getTtl("app:k1")).toBe(30);

  // L2 未命中：仅 1 次 getWithTtl，不写 L1。
  expect(await instance.get("missing")).toBeUndefined();
  expect(counts).toEqual({ get: 0, getTtl: 0, getWithTtl: 2 });
  expect(await local.has("app:missing")).toBe(false);

  // 永不过期 L2 条目：按 localTtl 回填。
  await remoteInner.set("app:forever", JSON.stringify("f"), { ttl: 0 });
  expect(await instance.get("forever")).toBe("f");
  expect(await local.getTtl("app:forever")).toBe(30);

  // getWithTtl 返回 ttl=0 时仍返回读到的值但跳过 L1 回填。
  override = async () => ({ value: JSON.stringify("ephemeral"), ttl: 0 });
  expect(await instance.get("zero-ttl")).toBe("ephemeral");
  expect(await local.has("app:zero-ttl")).toBe(false);

  // mget 在 remote 未实现 mget 但实现 getWithTtl 时也能复用单次 RPC 路径。
  override = undefined;
  await remoteInner.set("app:b1", JSON.stringify(1), { ttl: 100 });
  await remoteInner.set("app:b2", JSON.stringify(2), { ttl: 100 });
  const beforeCalls = counts.getWithTtl;
  const batch = await instance.mget<number>(["b1", "b2", "absent"]);
  expect([...batch.entries()]).toEqual([
    ["b1", 1],
    ["b2", 2],
  ]);
  expect(counts.getWithTtl - beforeCalls).toBe(3);
  expect(counts.get).toBe(0);
  expect(counts.getTtl).toBe(0);

  // 畸形返回值或底层异常遵守 onReadError 策略。
  override = async () => ({ value: 123, ttl: 10 });
  await expect(instance.get("bad")).rejects.toBeInstanceOf(CacheStoreError);

  const lenient = await createCache({
    namespace: "app",
    local: { store: new MemoryStore() },
    remote: { store: remote },
    failures: { onReadError: "miss" },
  });
  caches.push(lenient);
  override = async () => {
    throw new Error("rpc failed");
  };
  expect(await lenient.get("err")).toBeUndefined();
  override = undefined;
});

test("multi-level batch operations use native mget/mset/mdel on both local and remote stores", async () => {
  const localInner1 = new MemoryStore();
  const localInner2 = new MemoryStore();
  const remoteInner = new MemoryStore();
  const notifier = new TestNotifier();

  const makeTracked = (inner: MemoryStore) => {
    const calls = { mget: 0, mset: 0, mdel: 0, get: 0, set: 0, del: 0 };
    let failMget: Error | undefined;
    const store: CacheStore = {
      get: (k) => {
        calls.get++;
        return inner.get(k);
      },
      set: (k, v, o) => {
        calls.set++;
        return inner.set(k, v, o);
      },
      del: (k) => {
        calls.del++;
        return inner.del(k);
      },
      has: (k) => inner.has(k),
      getTtl: (k) => inner.getTtl(k),
      delByPattern: (p) => inner.delByPattern(p),
      clear: () => inner.clear(),
      mget: async (keys) => {
        calls.mget++;
        if (failMget) throw failMget;
        return inner.mget(keys);
      },
      mset: (entries: readonly CacheStoreSetEntry[]) => {
        calls.mset++;
        return inner.mset(entries);
      },
      mdel: (keys) => {
        calls.mdel++;
        return inner.mdel(keys);
      },
    };
    return {
      store,
      calls,
      setFailMget: (err: Error | undefined) => {
        failMget = err;
      },
    };
  };

  const l1 = makeTracked(localInner1);
  const l2 = makeTracked(localInner2);
  const r = makeTracked(remoteInner);

  const c1 = await createCache({
    namespace: "nat",
    local: { store: l1.store, defaultTtl: 1_000 },
    remote: { store: r.store },
    consistency: { notifier },
    failures: { onReadError: "miss" },
  });
  const c2 = await createCache({
    namespace: "nat",
    local: { store: l2.store, defaultTtl: 1_000 },
    remote: { store: r.store },
    consistency: { notifier },
  });
  caches.push(c1, c2);

  // mset 使用 local.mdel 清理本节点 L1，使用 remote.mset 批量写 L2，c2 收到失效消息也使用 local.mdel。
  await c1.mset(
    [
      ["k1", "v1"],
      ["k2", "v2"],
    ],
    { ttl: 10_000 },
  );
  expect(l1.calls.mdel).toBe(1);
  expect(r.calls.mset).toBe(1);
  expect(r.calls.set).toBe(0);
  expect(l2.calls.mdel).toBe(1);
  expect(l2.calls.del).toBe(0);

  // c2.mget 走 local.mget + remote.mget 并回填 L1。
  const fetched = await c2.mget<string>(["k1", "k2", "missing"]);
  expect([...fetched.entries()]).toEqual([
    ["k1", "v1"],
    ["k2", "v2"],
  ]);
  expect(l2.calls.mget).toBe(1);
  expect(r.calls.mget).toBe(1);
  expect(await localInner2.has("nat:k1")).toBe(true);
  expect(await localInner2.has("nat:k2")).toBe(true);

  // local.mget 失败且 onReadError="miss" 时自动全部回源 L2。
  l1.setFailMget(new Error("l1 batch down"));
  const fallback = await c1.mget<string>(["k1", "k2"]);
  expect([...fallback.entries()]).toEqual([
    ["k1", "v1"],
    ["k2", "v2"],
  ]);
  l1.setFailMget(undefined);

  // mdel 走 local.mdel 与 remote.mdel。
  expect(await c1.mdel(["k1", "k2", "missing"])).toBe(2);
  expect(r.calls.mdel).toBe(1);
  expect(r.calls.del).toBe(0);
  expect(await localInner2.has("nat:k1")).toBe(false);
  expect(await localInner2.has("nat:k2")).toBe(false);
});

test("multi-level mget prefers remote.mgetWithTtl and avoids per-key getTtl RPCs", async () => {
  const local = new MemoryStore();
  const remoteInner = new MemoryStore();
  let mgetWithTtlCalls = 0;
  let getTtlCalls = 0;
  const remote: CacheStore = {
    get: (k) => remoteInner.get(k),
    set: (k, v, o) => remoteInner.set(k, v, o),
    del: (k) => remoteInner.del(k),
    has: (k) => remoteInner.has(k),
    getTtl: (k) => {
      getTtlCalls++;
      return remoteInner.getTtl(k);
    },
    delByPattern: (p) => remoteInner.delByPattern(p),
    clear: () => remoteInner.clear(),
    mgetWithTtl: (keys) => {
      mgetWithTtlCalls++;
      return remoteInner.mgetWithTtl(keys);
    },
  };
  await remoteInner.set("app:a", JSON.stringify(1), { ttl: 500 });
  await remoteInner.set("app:b", JSON.stringify(2), { ttl: 500 });
  const instance = await createCache({
    namespace: "app",
    local: { store: local, defaultTtl: 100 },
    remote: { store: remote },
  });
  caches.push(instance);

  const result = await instance.mget<number>(["a", "b", "missing"]);
  expect([...result.entries()]).toEqual([
    ["a", 1],
    ["b", 2],
  ]);
  expect(mgetWithTtlCalls).toBe(1);
  expect(getTtlCalls).toBe(0);
  expect(await local.getTtl("app:a")).toBe(100);
  expect(await local.getTtl("app:b")).toBe(100);
  expect(await local.has("app:missing")).toBe(false);
});
