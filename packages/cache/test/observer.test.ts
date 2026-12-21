import { expect, test } from "bun:test";
import {
  CacheConfigurationError,
  CacheError,
  CacheKeyError,
  CacheNotifierError,
  CacheSerializationError,
  createCache,
  MemoryStore,
  type CacheObservation,
} from "../index.ts";
import { TestNotifier, TestStore } from "./helpers.ts";

test("the cache observer receives public operations with outcomes and durations", async () => {
  const observations: CacheObservation[] = [];
  const cache = await createCache({
    local: { store: new MemoryStore() },
    observer: {
      onOperation: (observation) => {
        observations.push(observation);
      },
    },
  });

  expect(await cache.get("missing")).toBeUndefined();
  await cache.set("a", "1");
  expect(await cache.get("a")).toBe("1");
  expect(await cache.has("a")).toBe(true);
  expect(await cache.getTtl("a")).toBe(-1);
  expect(await cache.getKeys()).toEqual(["a"]);
  expect(await cache.del("a")).toBe(true);
  expect(await cache.delByPattern("x*")).toBe(0);
  await cache.clear();
  await cache.close();

  expect(observations.map(({ operation, outcome }) => `${operation}:${outcome}`)).toEqual([
    "get:miss",
    "set:success",
    "get:hit",
    "has:hit",
    "getTtl:hit",
    "keys:success",
    "del:success",
    "delByPattern:miss",
    "clear:success",
    "close:success",
  ]);
  for (const observation of observations) {
    expect(Object.isFrozen(observation)).toBe(true);
    expect(observation.durationMs).toBeGreaterThanOrEqual(0);
  }
});

test("observer failures are isolated and error outcomes keep the cause", async () => {
  const errors: unknown[] = [];
  const cache = await createCache({
    local: { store: new MemoryStore() },
    observer: {
      onOperation(observation) {
        if (observation.outcome === "error") errors.push(observation.error);
        throw new Error("observer failed");
      },
    },
  });

  await cache.set("a", "1");
  expect(await cache.get("a")).toBe("1");

  const failing = await createCache({
    local: { store: new MemoryStore() },
    serializer: {
      serialize: () => {
        throw new Error("serialize failed");
      },
      deserialize: (value) => value as never,
    },
    observer: {
      onOperation: (observation) => {
        errors.push(observation);
      },
    },
  });
  await expect(failing.set("a", "1")).rejects.toBeInstanceOf(CacheSerializationError);
  const observation = errors.at(-1) as CacheObservation;
  expect(observation).toMatchObject({ operation: "set", outcome: "error" });
  expect(observation.error).toBeInstanceOf(Error);

  await cache.close();
  await failing.close();
});

test("observer isolates async rejected promises, reports batch & getOrSet validation errors, and deduplicates close()", async () => {
  const observations: CacheObservation[] = [];
  const cache = await createCache({
    local: { store: new MemoryStore() },
    observer: {
      onOperation(observation) {
        observations.push(observation);
        return Promise.reject(new Error("async observer failure")) as never;
      },
    },
  });

  await cache.mset([
    ["a", 1],
    ["b", 2],
  ]);
  expect((await cache.mget(["a", "missing"])).get("a")).toBe(1);
  expect((await cache.mget(["missing"])).size).toBe(0);
  expect(await cache.mdel(["a"])).toBe(1);
  expect(await cache.mdel(["missing"])).toBe(0);

  expect(await cache.getOrSet("c", () => 3)).toBe(3);
  expect(await cache.getOrSet("c", () => 4)).toBe(3);
  await expect(cache.getOrSet("", () => 1)).rejects.toBeInstanceOf(CacheKeyError);
  await expect(cache.getOrSet("d", () => 1, { ttl: -1 })).rejects.toBeInstanceOf(
    CacheConfigurationError,
  );
  await expect(cache.getOrSet("d", "not-fn" as never)).rejects.toBeInstanceOf(
    CacheConfigurationError,
  );

  await cache.close();
  await cache.close(); // 幂等重复关闭不得上报重复 close:success
  await expect(cache.getOrSet("c", () => 1)).rejects.toBeInstanceOf(CacheError);
  // 等待微任务刷新，验证异步被拒的 observer Promise 未引发未捕获拒绝。
  await Bun.sleep(5);

  expect(observations.map(({ operation, outcome }) => `${operation}:${outcome}`)).toEqual([
    "mset:success",
    "mget:hit",
    "mget:miss",
    "mdel:success",
    "mdel:miss",
    "get:miss",
    "set:success",
    "get:hit",
    "get:error",
    "get:error",
    "get:error",
    "close:success",
    "get:error",
  ]);
});

test("createCache init failure rollback does not emit a phantom close:success observation", async () => {
  const observations: CacheObservation[] = [];
  const notifier = new TestNotifier();
  notifier.failSubscribe = new Error("subscribe failed");

  await expect(
    createCache({
      local: { store: new TestStore() },
      remote: { store: new TestStore() },
      consistency: { notifier },
      observer: {
        onOperation: (obs) => {
          observations.push(obs);
        },
      },
    }),
  ).rejects.toBeInstanceOf(CacheNotifierError);

  expect(observations).toEqual([]);
});

test("multi-observer merges observer and observers in order, snapshots input array and isolates failures", async () => {
  const order: string[] = [];
  const list = [
    {
      onOperation(obs: CacheObservation) {
        order.push(`list0:${obs.operation}:${obs.outcome}`);
        return Promise.reject(new Error("async fail")) as never;
      },
    },
    {}, // 无 onOperation 的合法空观测器会被跳过
    {
      onOperation(obs: CacheObservation) {
        order.push(`list2:${obs.operation}:${obs.outcome}`);
      },
    },
  ];

  const cache = await createCache({
    observer: {
      onOperation(obs) {
        order.push(`single:${obs.operation}:${obs.outcome}`);
        throw new Error("sync fail");
      },
    },
    observers: list,
  });

  // 外部修改原数组不得影响已创建的 Cache 实例。
  list.push({
    onOperation(obs) {
      order.push(`late:${obs.operation}`);
    },
  });

  await cache.set("k", 1);
  expect(await cache.get("k")).toBe(1);
  expect(await cache.getOrSet("k", () => 2)).toBe(1);
  await cache.close();
  await Bun.sleep(5);

  expect(order).toEqual([
    "single:set:success",
    "list0:set:success",
    "list2:set:success",
    "single:get:hit",
    "list0:get:hit",
    "list2:get:hit",
    "single:get:hit",
    "list0:get:hit",
    "list2:get:hit",
    "single:close:success",
    "list0:close:success",
    "list2:close:success",
  ]);

  // 仅传入空 observer（无 onOperation）时保持零开销快路径。
  const emptyObserverCache = await createCache({ observer: {}, observers: [{}] });
  await emptyObserverCache.set("x", 1);
  expect(await emptyObserverCache.get("x")).toBe(1);
  await emptyObserverCache.close();
});

test("getOrSet emits a single get observation even when concurrent mutation triggers lookup recheck", async () => {
  const observations: CacheObservation[] = [];
  let getStartedResolve!: () => void;
  const getStarted = new Promise<void>((resolve) => {
    getStartedResolve = resolve;
  });
  let releaseGet!: () => void;
  const getGate = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  const remoteInner = new TestStore();
  const remote: TestStore = Object.assign(
    Object.create(Object.getPrototypeOf(remoteInner)),
    remoteInner,
  );
  let calls = 0;
  remote.get = async (key: string) => {
    calls++;
    if (calls === 1) {
      getStartedResolve();
      await getGate;
      return undefined;
    }
    return remoteInner.get(key);
  };
  remote.set = async (key: string, value: string, options) => remoteInner.set(key, value, options);
  remote.del = async (key: string) => remoteInner.del(key);
  remote.has = async (key: string) => remoteInner.has(key);
  remote.getTtl = async (key: string) => remoteInner.getTtl(key);
  remote.delByPattern = async (pattern: string) => remoteInner.delByPattern(pattern);
  remote.clear = async () => remoteInner.clear();

  const cache = await createCache({
    remote: { store: remote },
    observer: {
      onOperation(obs) {
        observations.push(obs);
      },
    },
  });

  const pending = cache.getOrSet("k", () => "from-factory");
  await getStarted;
  // Mutate while the initial lookup is in flight so !#tokenFresh(token) triggers a recheck.
  await cache.set("k", "from-set");
  releaseGet();
  expect(await pending).toBe("from-set");
  const getObs = observations.filter((o) => o.operation === "get");
  expect(getObs).toHaveLength(1);
  expect(getObs[0]?.outcome).toBe("hit");
  await cache.close();
});
