import { afterEach, expect, test } from "bun:test";
import {
  Cache,
  CacheConfigurationError,
  CacheError,
  CacheKeyError,
  CacheSerializationError,
  CacheStoreError,
  createCache,
  MemoryStore,
  type CacheObservation,
  type CacheOptions,
  type CacheSerializer,
  type CacheStore,
  type CacheStoreSetEntry,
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

async function cache(options: CacheOptions = {}): Promise<Cache> {
  const created = await createCache(options);
  caches.push(created);
  return created;
}

test("local Cache handles falsy/null values, TTL, has, del and namespace", async () => {
  const instance = await cache();
  await instance.set("null", null);
  await instance.set("false", false);
  await instance.set("zero", 0);
  await instance.set("empty", "");

  expect(await instance.get("null")).toBeNull();
  expect(await instance.get("false")).toBe(false);
  expect(await instance.get("zero")).toBe(0);
  expect(await instance.get("empty")).toBe("");
  expect(await instance.get("missing")).toBeUndefined();
  expect(await instance.has("null")).toBe(true);
  expect(await instance.has("missing")).toBe(false);
  expect(await instance.getTtl("null")).toBe(-1);
  expect(await instance.getTtl("missing")).toBe(0);

  await instance.set("short", "v", { ttl: 50 });
  expect(await instance.getTtl("short")).toBeGreaterThan(0);
  expect(await instance.del("short")).toBe(true);
  expect(await instance.del("short")).toBe(false);
  expect(await instance.getTtl("short")).toBe(0);
  expect(instance.namespace).toBe("");
  expect(instance.closed).toBe(false);
});

test("default TTL and explicit TTL semantics use the store's clock", async () => {
  let now = 0;
  const local = new TestStore({ clock: () => now });
  const instance = await cache({ local: { store: local }, defaultTtl: 100 });
  await instance.set("default", 1);
  expect(await instance.getTtl("default")).toBe(100);
  now = 100;
  expect(await instance.get("default")).toBeUndefined();

  await instance.set("forever", 1, { ttl: 0 });
  now = 10_000;
  expect(await instance.getTtl("forever")).toBe(-1);
  expect(await instance.get("forever")).toBe(1);
});

test("keys, patterns and namespace boundaries", async () => {
  const local = new TestStore();
  const instance = await cache({ namespace: "app", local: { store: local }, maxKeyLength: 32 });

  await instance.set("user:1", { id: 1 });
  await instance.set("user:2", { id: 2 });
  await instance.set("session:a", "s");
  expect(await local.inner.get("app:user:1")).toBe(JSON.stringify({ id: 1 }));
  expect(await instance.delByPattern("user:*")).toBe(2);
  expect(await local.inner.get("app:user:1")).toBeUndefined();
  expect(await instance.delByPattern("session:?")).toBe(1);

  await local.inner.set("other:key", "keep");
  await instance.set("user:3", { id: 3 });
  await instance.clear();
  expect(await local.inner.get("app:user:3")).toBeUndefined();
  expect(await local.inner.get("other:key")).toBe("keep");

  await expect(instance.set("", 1)).rejects.toBeInstanceOf(CacheKeyError);
  await expect(instance.set("x".repeat(33), 1)).rejects.toBeInstanceOf(CacheKeyError);
  await expect(instance.delByPattern("x".repeat(33))).rejects.toBeInstanceOf(CacheKeyError);
});

test("getKeys and getKeysByPattern return logical keys inside the namespace", async () => {
  const local = new TestStore();
  const instance = await cache({ namespace: "app", local: { store: local }, maxKeyLength: 32 });
  await instance.set("user:1", 1);
  await instance.set("user:2", 2);
  await instance.set("other", 3);
  await local.inner.set("outside:key", "keep");

  expect((await instance.getKeys()).sort()).toEqual(["other", "user:1", "user:2"]);
  expect((await instance.getKeysByPattern("user:?")).sort()).toEqual(["user:1", "user:2"]);
  expect(await instance.getKeysByPattern("missing:*")).toEqual([]);
  await expect(instance.getKeysByPattern("x".repeat(33))).rejects.toBeInstanceOf(CacheKeyError);
});

test("getKeys fails explicitly when the authoritative store cannot enumerate keys", async () => {
  const local = new TestStore();
  Object.defineProperty(local, "keys", { value: undefined });
  const instance = await cache({ local: { store: local } });
  await expect(instance.getKeys()).rejects.toBeInstanceOf(CacheConfigurationError);
});

test("getKeys wraps store failures and propagates enumeration errors", async () => {
  const local = new TestStore();
  local.failures.set("keys", new Error("keys failed"));
  const instance = await cache({ local: { store: local }, failures: { onReadError: "miss" } });
  await expect(instance.getKeys()).rejects.toBeInstanceOf(CacheStoreError);

  const invalid = new TestStore();
  Object.defineProperty(invalid, "keys", { value: async () => ({}) });
  const second = await cache({ local: { store: invalid } });
  await expect(second.getKeys()).rejects.toBeInstanceOf(CacheStoreError);
});

test("clear without namespace clears the whole local store", async () => {
  const local = new TestStore();
  const instance = await cache({ local: { store: local } });
  await instance.set("a", 1);
  await instance.set("b", 2);
  expect((await instance.getKeys()).sort()).toEqual(["a", "b"]);
  await instance.clear();
  expect(local.calls.clear).toBe(1);
  expect(local.inner.size).toBe(0);
});

test("getOrSet reuses cache, caches null, skips undefined and cleans singleflight", async () => {
  const instance = await cache();
  let calls = 0;
  expect(
    await instance.getOrSet("null", () => {
      calls++;
      return null;
    }),
  ).toBeNull();
  expect(
    await instance.getOrSet("null", () => {
      calls++;
      return "other";
    }),
  ).toBeNull();
  expect(calls).toBe(1);

  let undefinedCalls = 0;
  expect(
    await instance.getOrSet("undefined", () => {
      undefinedCalls++;
      return undefined;
    }),
  ).toBeUndefined();
  expect(
    await instance.getOrSet("undefined", () => {
      undefinedCalls++;
      return undefined;
    }),
  ).toBeUndefined();
  expect(undefinedCalls).toBe(2);

  let concurrent = 0;
  const factory = async () => {
    concurrent++;
    await Bun.sleep(10);
    return { value: 1 };
  };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => instance.getOrSet("joined", factory)),
  );
  expect(concurrent).toBe(1);
  expect(results.every((value) => value.value === 1)).toBe(true);

  let failed = 0;
  await expect(
    instance.getOrSet("retry", async () => {
      failed++;
      throw new Error("factory failed");
    }),
  ).rejects.toThrow("factory failed");
  expect(
    await instance.getOrSet("retry", async () => {
      failed++;
      return "ok";
    }),
  ).toBe("ok");
  expect(failed).toBe(2);
  expect(await instance.getTtl("retry")).toBe(-1);
});

test("singleflight can be disabled and TTL is passed to set", async () => {
  const instance = await cache({ singleflight: { enabled: false } });
  let calls = 0;
  const factory = async () => {
    calls++;
    await Bun.sleep(10);
    return "value";
  };
  await Promise.all([
    instance.getOrSet("key", factory, { ttl: 100 }),
    instance.getOrSet("key", factory, { ttl: 100 }),
  ]);
  expect(calls).toBe(2);
  expect(await instance.getTtl("key")).toBeGreaterThan(0);
});

test("serialization errors and custom async serializers are wrapped", async () => {
  const instance = await cache();
  const circular: { self?: typeof circular } = {};
  circular.self = circular;
  await expect(instance.set("circular", circular)).rejects.toBeInstanceOf(CacheSerializationError);
  await expect(instance.set("undefined", undefined as never)).rejects.toBeInstanceOf(CacheError);
  await expect(instance.set("bad-ttl", 1, { ttl: -1 })).rejects.toThrow();
  await expect(instance.set("nan-ttl", 1, { ttl: Number.NaN })).rejects.toThrow();

  const local = new TestStore();
  const serializer: CacheSerializer = {
    serialize: async (value) => JSON.stringify(value),
    deserialize: async <T>(value: string) => JSON.parse(value) as T,
  };
  const custom = await cache({ local: { store: local }, serializer });
  await custom.set("key", { ok: true });
  expect(await custom.get("key")).toEqual({ ok: true });

  await local.inner.set("broken", "{", { ttl: 0 });
  await expect(custom.get("broken")).rejects.toBeInstanceOf(CacheSerializationError);
});

test("custom local stores are not closed by Cache and close is idempotent", async () => {
  const local = new TestStore();
  const instance = await cache({ local: { store: local } });
  await instance.set("key", 1);
  await instance.close();
  expect(local.closeCalled).toBe(false);
  await instance.close();
  expect(instance.closed).toBe(true);
  await expect(instance.get("key")).rejects.toBeInstanceOf(CacheError);
  await expect(instance.set("key", 1)).rejects.toBeInstanceOf(CacheError);
  await expect(instance.has("key")).rejects.toBeInstanceOf(CacheError);
  await expect(instance.getTtl("key")).rejects.toBeInstanceOf(CacheError);
  await expect(instance.del("key")).rejects.toBeInstanceOf(CacheError);
  await expect(instance.clear()).rejects.toBeInstanceOf(CacheError);
  await expect(instance.getOrSet("key", () => 1)).rejects.toBeInstanceOf(CacheError);
  await expect(instance.delByPattern("*")).rejects.toBeInstanceOf(CacheError);
  await expect(instance.getKeys()).rejects.toBeInstanceOf(CacheError);
  await expect(instance.getKeysByPattern("*")).rejects.toBeInstanceOf(CacheError);
});

test("local-only store failures surface as CacheStoreError", async () => {
  const local = new TestStore();
  const instance = await cache({ local: { store: local }, failures: { onReadError: "throw" } });

  local.failures.set("set", new Error("set"));
  await expect(instance.set("key", 1)).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("set");

  local.failures.set("del", new Error("del"));
  await expect(instance.del("key")).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("del");

  local.failures.set("getTtl", new Error("ttl"));
  await expect(instance.getTtl("key")).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("getTtl");

  local.failures.set("delByPattern", new Error("pattern"));
  await expect(instance.delByPattern("*")).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("delByPattern");

  local.failures.set("get", new Error("get"));
  await expect(instance.get("key")).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("get");

  local.failures.set("has", new Error("has"));
  await expect(instance.has("key")).rejects.toBeInstanceOf(CacheStoreError);
});

test("serializer contract violations and arbitrary serializer errors are wrapped", async () => {
  const invalid = await cache({
    serializer: {
      serialize: () => undefined as never,
      deserialize: <T>(value: string) => value as T,
    },
  });
  await expect(invalid.set("key", 1)).rejects.toBeInstanceOf(CacheSerializationError);

  const throwing = await cache({
    serializer: {
      serialize: () => {
        throw new Error("serializer failed");
      },
      deserialize: <T>() => 1 as T,
    },
  });
  await expect(throwing.set("key", 1)).rejects.toBeInstanceOf(CacheSerializationError);

  // 同步反序列化抛错（原生 JsonCacheSerializer 与自定义同步反序列化器）均正确包装为 CacheSerializationError。
  const brokenLocal = new TestStore();
  await brokenLocal.inner.set("broken", "{");
  const defaultJson = await cache({ local: { store: brokenLocal } });
  await expect(defaultJson.get("broken")).rejects.toBeInstanceOf(CacheSerializationError);

  const syncBad = await cache({
    local: { store: brokenLocal },
    serializer: {
      serialize: (v) => JSON.stringify(v),
      deserialize: () => {
        throw new Error("sync deserialize failed");
      },
    },
  });
  await expect(syncBad.get("broken")).rejects.toBeInstanceOf(CacheSerializationError);
});

test("onApplicationShutdown, onModuleDestroy and dispose close the cache idempotently", async () => {
  const first = await createCache();
  await first.onApplicationShutdown();
  expect(first.closed).toBe(true);

  const second = await createCache();
  await second.onModuleDestroy();
  expect(second.closed).toBe(true);

  const third = await createCache();
  await third.dispose();
  expect(third.closed).toBe(true);
});

test("getOrSet issues only a single get() on an uncontended cold miss", async () => {
  const local = new TestStore();
  const remote = new TestStore();
  const observations: CacheObservation[] = [];
  const instance = await cache({
    namespace: "app",
    local: { store: local },
    remote: { store: remote },
    observer: {
      onOperation: (obs) => {
        observations.push(obs);
      },
    },
  });

  const value = await instance.getOrSet("cold", () => ({ ok: true }));
  expect(value).toEqual({ ok: true });
  expect(local.calls.get).toBe(1);
  expect(remote.calls.get).toBe(1);
  expect(observations.map((obs) => `${obs.operation}:${obs.outcome}`)).toEqual([
    "get:miss",
    "set:success",
  ]);
});

test("getOrSet detects direct and mutual singleflight re-entrancy without deadlocking", async () => {
  const instance = await cache();

  await expect(
    instance.getOrSet("self", () => instance.getOrSet("self", () => "inner")),
  ).rejects.toBeInstanceOf(CacheError);

  await expect(
    instance.getOrSet("a", () =>
      instance.getOrSet("b", () => instance.getOrSet("a", () => "cycle")),
    ),
  ).rejects.toBeInstanceOf(CacheError);

  // 非循环的不同 Key 嵌套调用应正常工作。
  const nested = await instance.getOrSet("outer", async () => {
    const inner = await instance.getOrSet("inner", () => 21);
    return inner * 2;
  });
  expect(nested).toBe(42);
  expect(await instance.get("outer")).toBe(42);
  expect(await instance.get("inner")).toBe(21);
});

test("getKeys uses MemoryStore fast path while honoring namespace and maxKeyLength", async () => {
  const store = new MemoryStore();
  const instance = await cache({ namespace: "ns", local: { store }, maxKeyLength: 10 });
  await instance.set("ok:1", 1);
  await instance.set("ok:2", 2);
  await store.set("ns:too-long-key-value", "1");
  await store.set("other:key", "1");

  expect((await instance.getKeys()).sort()).toEqual(["ok:1", "ok:2"]);
  expect((await instance.getKeysByPattern("ok:?")).sort()).toEqual(["ok:1", "ok:2"]);

  const plainStore = new MemoryStore();
  const plain = await cache({ local: { store: plainStore }, maxKeyLength: 5 });
  await plain.set("a", 1);
  await plainStore.set("toolong", "1");
  expect(await plain.getKeys()).toEqual(["a"]);
});

test("createCache attaches package: 'cache' to provided loggers", async () => {
  const { logger, logs } = captureLogger();
  const instance = await cache({
    local: { store: new TestStore() },
    remote: { store: new TestStore() },
    logger,
  });
  expect(instance.closed).toBe(false);
  const warn = logs.find((entry) => entry.level === "warn");
  expect(warn?.error).toMatchObject({ package: "cache", event: "cache.notifierMissing" });
});

test("batch mget, mset and mdel handle deduplication, falsy values, Map input, TTL and errors", async () => {
  const local = new TestStore();
  const instance = await cache({ namespace: "batch", local: { store: local } });

  await instance.mset(
    [
      ["null", null],
      ["false", false],
      ["zero", 0],
      ["empty", ""],
      ["dup", "first"],
      ["dup", "second"],
    ],
    { ttl: 10_000 },
  );

  await instance.mset(new Map([["mapKey", { ok: true }]]));
  await instance.mset([]);
  await instance.mset(new Map());

  const result = await instance.mget([
    "null",
    "missing",
    "false",
    "zero",
    "empty",
    "dup",
    "dup",
    "mapKey",
  ]);
  expect([...result.entries()]).toEqual([
    ["null", null],
    ["false", false],
    ["zero", 0],
    ["empty", ""],
    ["dup", "second"],
    ["mapKey", { ok: true }],
  ]);
  expect(result.has("missing")).toBe(false);
  expect((await instance.mget([])).size).toBe(0);
  expect(await instance.getTtl("null")).toBeGreaterThan(0);

  expect(await instance.mdel(["null", "null", "missing", "empty"])).toBe(2);
  expect(await instance.mdel([])).toBe(0);
  expect(await instance.has("null")).toBe(false);
  expect(await instance.has("false")).toBe(true);

  // 非法参数与非法值必须快速失败且不造成部分写入。
  await expect(instance.mget("bad" as never)).rejects.toBeInstanceOf(CacheConfigurationError);
  await expect(instance.mget([""])).rejects.toBeInstanceOf(CacheKeyError);
  await expect(instance.mdel("bad" as never)).rejects.toBeInstanceOf(CacheConfigurationError);
  await expect(instance.mdel([""])).rejects.toBeInstanceOf(CacheKeyError);
  await expect(instance.mset("bad" as never)).rejects.toBeInstanceOf(CacheConfigurationError);
  await expect(instance.mset([["only-key"] as never])).rejects.toBeInstanceOf(
    CacheConfigurationError,
  );
  await expect(
    instance.mset([
      ["ok-before-bad", 1],
      ["bad", undefined as never],
    ]),
  ).rejects.toBeInstanceOf(CacheConfigurationError);
  await expect(
    instance.mset(
      // @ts-expect-error 模拟未检查的 JS 调用，验证整批不写入。
      new Map<string, unknown>([
        ["ok-before-bad", 1],
        ["bad", undefined],
      ]),
    ),
  ).rejects.toBeInstanceOf(CacheConfigurationError);
  expect(await instance.has("ok-before-bad")).toBe(false);

  const circular: { self?: typeof circular } = {};
  circular.self = circular;
  await expect(
    instance.mset([
      ["ok-before-circ", 1],
      ["circ", circular],
    ]),
  ).rejects.toBeInstanceOf(CacheSerializationError);
  expect(await instance.has("ok-before-circ")).toBe(false);

  // 本地 Store 失败在单层模式中抛 CacheStoreError。
  local.failures.set("set", new Error("local mset"));
  await expect(instance.mset([["x", 1]])).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("set");

  local.failures.set("del", new Error("local mdel"));
  await expect(instance.mdel(["false"])).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("del");

  local.failures.set("get", new Error("local mget fallback"));
  await expect(instance.mget(["false"])).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("get");

  await instance.close();
  await expect(instance.mget(["a"])).rejects.toBeInstanceOf(CacheError);
  await expect(instance.mset([["a", 1]])).rejects.toBeInstanceOf(CacheError);
  await expect(instance.mdel(["a"])).rejects.toBeInstanceOf(CacheError);
});

test("Cache uses native store mget/mset/mdel when available and validates malformed mget results", async () => {
  const inner = new MemoryStore();
  const counts = { get: 0, set: 0, del: 0, mget: 0, mset: 0, mdel: 0 };
  let mgetOverride: (() => Promise<unknown>) | undefined;
  const batchStore: CacheStore = {
    get: (k) => {
      counts.get++;
      return inner.get(k);
    },
    set: (k, v, o) => {
      counts.set++;
      return inner.set(k, v, o);
    },
    del: (k) => {
      counts.del++;
      return inner.del(k);
    },
    has: (k) => inner.has(k),
    getTtl: (k) => inner.getTtl(k),
    delByPattern: (p) => inner.delByPattern(p),
    clear: () => inner.clear(),
    mget: (keys) => {
      counts.mget++;
      if (mgetOverride) return mgetOverride() as never;
      return inner.mget(keys);
    },
    mset: (entries: readonly CacheStoreSetEntry[]) => {
      counts.mset++;
      return inner.mset(entries);
    },
    mdel: (keys) => {
      counts.mdel++;
      return inner.mdel(keys);
    },
  };

  const instance = await cache({
    namespace: "nat",
    local: { store: batchStore },
    serializer: {
      serialize: async (v) => JSON.stringify(v),
      deserialize: async <T>(raw: string) => JSON.parse(raw) as T,
    },
  });

  await instance.mset(
    [
      ["a", 1],
      ["b", 2],
      ["c", null],
    ],
    { ttl: 5_000 },
  );
  expect(counts.mset).toBe(1);
  expect(counts.set).toBe(0);

  const got = await instance.mget<number | null>(["a", "missing", "c", "b"]);
  expect(counts.mget).toBe(1);
  expect(counts.get).toBe(0);
  expect([...got.entries()]).toEqual([
    ["a", 1],
    ["c", null],
    ["b", 2],
  ]);

  expect(await instance.mdel(["a", "c", "missing"])).toBe(2);
  expect(counts.mdel).toBe(1);
  expect(counts.del).toBe(0);

  // 畸形 mget 返回值（长度不匹配或非数组）按 onReadError 策略处理。
  mgetOverride = async () => ["only-one"];
  await expect(instance.mget(["b", "c"])).rejects.toBeInstanceOf(CacheStoreError);

  const lenient = await cache({
    local: { store: batchStore },
    failures: { onReadError: "miss" },
  });
  mgetOverride = async () => "not-an-array";
  expect((await lenient.mget(["b"])).size).toBe(0);
  mgetOverride = undefined;
});

test("getOrSet L1 fast path handles hits, async serializer, read errors and deserialize errors", async () => {
  const local = new TestStore();
  const observations: CacheObservation[] = [];
  const asyncSerializer: CacheSerializer = {
    serialize: async (v) => JSON.stringify(v),
    deserialize: async <T>(raw: string) => {
      if (raw === '"__undef__"') return undefined as T;
      if (raw === '"__custom_ser_err__"') throw new CacheSerializationError("deserialize");
      return JSON.parse(raw) as T;
    },
  };
  const instance = await cache({
    local: { store: local },
    serializer: asyncSerializer,
    observer: {
      onOperation: (obs) => {
        observations.push(obs);
      },
    },
  });

  await instance.set("null", null);
  await instance.set("zero", 0);
  let factoryCalls = 0;
  expect(
    await instance.getOrSet("null", () => {
      factoryCalls++;
      return "x";
    }),
  ).toBeNull();
  expect(
    await instance.getOrSet("zero", () => {
      factoryCalls++;
      return 1;
    }),
  ).toBe(0);
  expect(factoryCalls).toBe(0);

  // 反序列化返回 undefined 时视作未命中，走 factory 回源。
  await local.inner.set("undef-val", '"__undef__"');
  expect(await instance.getOrSet("undef-val", () => "reloaded")).toBe("reloaded");

  // 异步反序列化抛出 CacheSerializationError 或一般错误均被正确传播并上报 get:error。
  await local.inner.set("ser-err", '"__custom_ser_err__"');
  await expect(instance.getOrSet("ser-err", () => "x")).rejects.toBeInstanceOf(
    CacheSerializationError,
  );
  await local.inner.set("bad-json", "{");
  await expect(instance.getOrSet("bad-json", () => "x")).rejects.toBeInstanceOf(
    CacheSerializationError,
  );

  // local.get 失败在 onReadError="throw" 时上报 get:error 并抛出 CacheStoreError。
  local.failures.set("get", new Error("l1 down"));
  await expect(instance.getOrSet("any", () => "x")).rejects.toBeInstanceOf(CacheStoreError);
  local.failures.delete("get");

  // onReadError="miss" 时 L1 读失败按未命中处理并继续执行 factory。
  const lenientLocal = new TestStore();
  lenientLocal.failures.set("get", new Error("l1 transient"));
  const lenient = await cache({
    local: { store: lenientLocal },
    failures: { onReadError: "miss" },
  });
  expect(await lenient.getOrSet("k", () => "from-factory")).toBe("from-factory");
  expect(lenientLocal.calls.get).toBe(1);

  expect(
    observations.filter((o) => o.operation === "get" && o.outcome === "hit").length,
  ).toBeGreaterThanOrEqual(2);
  expect(observations.filter((o) => o.operation === "get" && o.outcome === "error").length).toBe(3);
});

test("ownsStore and ownsNotifier opt-in close external resources, deduplicate shared stores and clean up on rollback", async () => {
  const local = new TestStore();
  const remote = new TestStore();
  const notifier = new TestNotifier();

  const owned = await createCache({
    namespace: "owned",
    local: { store: local, ownsStore: true },
    remote: { store: remote, ownsStore: true },
    consistency: { notifier, ownsNotifier: true },
  });
  await owned.close();
  expect(local.closeCalled).toBe(true);
  expect(remote.closeCalled).toBe(true);
  expect(notifier.closeCalled).toBe(true);
  expect(local.calls.close).toBe(1);
  expect(remote.calls.close).toBe(1);

  // 同一个 Store 引用同时传给 local 和 remote 且均 ownsStore: true 时只关闭一次。
  const shared = new TestStore();
  const sharedCache = await createCache({
    local: { store: shared, ownsStore: true },
    remote: { store: shared, ownsStore: true },
  });
  await sharedCache.close();
  expect(shared.calls.close).toBe(1);

  // 关闭拥有的 remote / notifier 失败时汇总进 AggregateError。
  const failingLocal = new TestStore();
  const failingRemote = new TestStore();
  failingLocal.failures.set("close", new Error("local close"));
  failingRemote.failures.set("close", new Error("remote close"));
  const failingNotifier = new TestNotifier();
  failingNotifier.close = async () => {
    throw new Error("notifier close");
  };
  const failingCache = await createCache({
    local: { store: failingLocal, ownsStore: true },
    remote: { store: failingRemote, ownsStore: true },
    consistency: { notifier: failingNotifier, ownsNotifier: true },
  });
  const agg = await failingCache.close().catch((err) => err);
  expect(agg).toBeInstanceOf(AggregateError);
  expect((agg as AggregateError).errors).toHaveLength(3);

  // 初始化失败回滚时，已声明 ownsStore/ownsNotifier 的外部资源会被自动关闭。
  const rollbackLocal = new TestStore();
  const rollbackRemote = new TestStore();
  const rollbackNotifier = new TestNotifier();
  rollbackNotifier.failSubscribe = new Error("sub fail");
  await expect(
    createCache({
      local: { store: rollbackLocal, ownsStore: true },
      remote: { store: rollbackRemote, ownsStore: true },
      consistency: { notifier: rollbackNotifier, ownsNotifier: true },
    }),
  ).rejects.toThrow();
  expect(rollbackLocal.closeCalled).toBe(true);
  expect(rollbackRemote.closeCalled).toBe(true);
  expect(rollbackNotifier.closeCalled).toBe(true);
});

test("Cache supports standard [Symbol.asyncDispose]() and await using", async () => {
  const local = new TestStore();
  let ref!: Cache;
  {
    await using scoped = await createCache({ local: { store: local, ownsStore: true } });
    ref = scoped;
    await scoped.set("k", "v");
    expect(await scoped.get("k")).toBe("v");
    expect(scoped.closed).toBe(false);
  }
  expect(ref.closed).toBe(true);
  expect(local.closeCalled).toBe(true);
  // 重复调用 [Symbol.asyncDispose] 幂等安全。
  await ref[Symbol.asyncDispose]();
});

test("Cache.scope isolates prefixed keys, nested scopes, mget/mset/clear without wiping parent", async () => {
  await using root = await createCache({ namespace: "app" });
  const users = root.scope("users");
  const profiles = users.scope("profiles");

  await root.set("global", 1);
  await users.set("42", { name: "Ada" });
  await profiles.mset([
    ["42", { bio: "dev" }],
    ["99", { bio: "ops" }],
  ]);

  expect(users.namespace).toBe("app:users");
  expect(profiles.namespace).toBe("app:users:profiles");
  expect(await users.get<{ name: string }>("42")).toEqual({ name: "Ada" });
  expect(await root.get("users:42")).toEqual({ name: "Ada" });
  expect([...(await profiles.mget(["42", "99", "missing"])).entries()]).toEqual([
    ["42", { bio: "dev" }],
    ["99", { bio: "ops" }],
  ]);
  expect((await profiles.getKeys()).sort()).toEqual(["42", "99"]);

  await profiles.clear();
  expect(await profiles.get("42")).toBeUndefined();
  expect(await users.get("42")).toEqual({ name: "Ada" });
  expect(await root.get("global")).toBe(1);
  expect(() => root.scope("")).toThrow(CacheKeyError);
  expect(() => root.scope("bad*")).toThrow(CacheKeyError);
});

test("direct new Cache(options) normalizes options, works synchronously with MemoryStore, and guards notifier", async () => {
  const local = new MemoryStore();
  const direct = new Cache({ namespace: "direct", local: { store: local } });
  caches.push(direct);
  await direct.set("k", { ok: true });
  expect(await direct.get<{ ok: boolean }>("k")).toEqual({ ok: true });
  expect(await local.has("direct:k")).toBe(true);

  const defaultDirect = new Cache();
  caches.push(defaultDirect);
  await defaultDirect.set("a", 123);
  expect(await defaultDirect.get<number>("a")).toBe(123);

  // Direct call with extra unrecognized field `{ store }` still normalizes cleanly instead of crashing.
  const storeField = new Cache({ store: local } as unknown as CacheOptions);
  caches.push(storeField);
  await storeField.set("x", "y");
  expect(await storeField.get<string>("x")).toBe("y");

  expect(() => new Cache({ namespace: "bad:ns" })).toThrow(CacheConfigurationError);
  expect(
    () =>
      new Cache({
        local: { store: new TestStore() },
        remote: { store: new TestStore() },
        consistency: { notifier: new TestNotifier() },
      }),
  ).toThrow(CacheConfigurationError);
});

test("local-only MemoryStore bypasses #localTail while preserving epoch protection", async () => {
  const local = new MemoryStore();
  const instance = await cache({ local: { store: local } });
  const order: string[] = [];
  const p1 = instance.set("k", "v1").then(() => order.push("s1"));
  const p2 = instance.set("k", "v2").then(() => order.push("s2"));
  await Promise.all([p1, p2]);
  expect(order).toEqual(["s1", "s2"]);
  expect(await instance.get<string>("k")).toBe("v2");
  expect(await instance.del("k")).toBe(true);
  expect(await instance.get("k")).toBeUndefined();
});
