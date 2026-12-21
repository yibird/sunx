import { expect, test } from "bun:test";
import { CacheConfigurationError, CacheError, CacheKeyError, MemoryStore } from "../index.ts";

test("MemoryStore stores falsy values, TTLs and deletes with correct miss semantics", async () => {
  let now = 0;
  const store = new MemoryStore({ clock: () => now, maxEntries: 10 });

  await store.set("null", "null");
  await store.set("false", "false");
  await store.set("zero", "0");
  await store.set("empty", "");
  expect(await store.has("null")).toBe(true);
  expect(await store.has("false")).toBe(true);
  expect(await store.has("zero")).toBe(true);
  expect(await store.has("empty")).toBe(true);
  expect(await store.get("empty")).toBe("");
  expect(await store.getTtl("null")).toBe(-1);

  await store.set("ttl", "value", { ttl: 100 });
  expect(await store.getTtl("ttl")).toBe(100);
  now = 81;
  expect(await store.getTtl("ttl")).toBe(19);
  now = 100;
  expect(await store.get("ttl")).toBeUndefined();
  expect(await store.has("ttl")).toBe(false);
  expect(await store.del("ttl")).toBe(false);
  expect(store.expirations).toBe(1);

  expect(await store.del("empty")).toBe(true);
  expect(await store.del("empty")).toBe(false);
});

test("MemoryStore applies LRU eviction at capacity", async () => {
  const store = new MemoryStore({ maxEntries: 2 });
  await store.set("a", "1");
  await store.set("b", "2");
  expect(await store.get("a")).toBe("1"); // refresh a; b is now oldest
  await store.set("c", "3");
  expect(await store.has("a")).toBe(true);
  expect(await store.has("b")).toBe(false);
  expect(await store.has("c")).toBe(true);
  expect(store.size).toBe(2);
  expect(store.evictions).toBe(1);

  await store.set("a", "updated");
  expect(store.evictions).toBe(1);
  expect(await store.get("a")).toBe("updated");
});

test("MemoryStore pattern delete uses Glob semantics and skips expired entries", async () => {
  let now = 0;
  const store = new MemoryStore({ clock: () => now });
  await store.set("user:1", "1");
  await store.set("user:2", "2");
  await store.set("session:a", "a");
  await store.set("a[1]", "literal");
  await store.set("expired", "gone", { ttl: 10 });
  now = 20;

  expect(await store.delByPattern("user:*")).toBe(2);
  expect(await store.has("user:1")).toBe(false);
  expect(await store.delByPattern("session:?")).toBe(1);
  expect(await store.delByPattern("a[1]")).toBe(1);
  expect(await store.delByPattern("*")).toBe(0);
  expect(store.expirations).toBe(1);
});

test("MemoryStore lists live keys with Glob patterns", async () => {
  let now = 0;
  const store = new MemoryStore({ clock: () => now });
  await store.set("user:1", "1");
  await store.set("user:2", "2");
  await store.set("session:a", "a");
  await store.set("expired", "x", { ttl: 5 });
  now = 10;
  expect(await store.keys()).toEqual(["user:1", "user:2", "session:a"]);
  expect(await store.keys("user:*")).toEqual(["user:1", "user:2"]);
  expect(await store.keys("session:?")).toEqual(["session:a"]);
  expect(await store.keys("missing:*")).toEqual([]);
});

test("MemoryStore sweep clears expired entries and close releases the timer", async () => {
  const store = new MemoryStore({ sweepIntervalMs: 5, maxEntries: 10 });
  await store.set("gone", "value", { ttl: 5 });
  await store.set("kept", "value");
  await Bun.sleep(30);
  expect(await store.has("gone")).toBe(false);
  expect(await store.has("kept")).toBe(true);
  expect(store.expirations).toBeGreaterThanOrEqual(1);

  await store.close();
  expect(store.closed).toBe(true);
  await store.close();
  const closedError = await store.get("kept").catch((error) => error);
  expect(closedError).toBeInstanceOf(CacheError);
  expect(closedError).not.toBeInstanceOf(CacheConfigurationError);
  expect(closedError.name).toBe("CacheError");
});

test("MemoryStore purges expired entries before evicting live LRU entries at capacity", async () => {
  let now = 0;
  const store = new MemoryStore({ maxEntries: 2, clock: () => now });
  await store.set("live", "keep");
  await store.set("expired", "temp", { ttl: 10 });
  now = 20;

  await store.set("fresh", "new");
  expect(await store.has("live")).toBe(true);
  expect(await store.has("fresh")).toBe(true);
  expect(await store.has("expired")).toBe(false);
  expect(store.expirations).toBe(1);
  expect(store.evictions).toBe(0);

  await store.set("third", "overflow");
  expect(await store.has("live")).toBe(false);
  expect(await store.has("fresh")).toBe(true);
  expect(await store.has("third")).toBe(true);
  expect(store.evictions).toBe(1);
});

test("MemoryStore.getTtl uses a single consistent clock reading and never returns 1 for expired keys", async () => {
  let clockCalls = 0;
  let now = 0;
  const store = new MemoryStore({
    clock: () => {
      clockCalls++;
      return now;
    },
  });
  await store.set("k", "v", { ttl: 100 });
  clockCalls = 0;
  now = 99;
  expect(await store.getTtl("k")).toBe(1);
  expect(clockCalls).toBe(1);

  clockCalls = 0;
  now = 100;
  expect(await store.getTtl("k")).toBe(0);
  expect(clockCalls).toBe(1);
});

test("MemoryStore Glob matching supports newlines, surrogate pairs and resists ReDoS", async () => {
  let clockCalls = 0;
  const store = new MemoryStore({
    clock: () => {
      clockCalls++;
      return 0;
    },
  });
  await store.set("line\nbreak", "1");
  await store.set("cr\r\u2028\u2029end", "2");
  await store.set("user:😀", "emoji");
  await store.set("user:😀😀", "two");
  await store.set("regex.+^$()[]{}|", "literal");

  expect(await store.keys("line*")).toEqual(["line\nbreak"]);
  expect(await store.keys("cr*end")).toEqual(["cr\r\u2028\u2029end"]);
  expect(await store.keys("user:?")).toEqual(["user:😀"]);
  expect(await store.keys("user:??")).toEqual(["user:😀😀"]);
  expect(await store.keys("user:😀")).toEqual(["user:😀"]);
  expect(await store.keys("regex.+^$()[]{}|")).toEqual(["regex.+^$()[]{}|"]);
  expect(await store.keys("***")).toHaveLength(5);

  // delByPattern / keys 均在循环外仅读取一次时钟。
  clockCalls = 0;
  expect(await store.keys("*")).toHaveLength(5);
  expect(clockCalls).toBe(1);
  clockCalls = 0;
  expect(await store.delByPattern("line*")).toBe(1);
  expect(clockCalls).toBe(1);

  // ReDoS 压测模式必须在线性/多项式时间内完成。
  const payload = "a".repeat(2_000);
  await store.set(payload, "stress");
  const startedAt = performance.now();
  const matched = await store.keys(`${"*a".repeat(25)}*b`);
  expect(matched).toEqual([]);
  expect(performance.now() - startedAt).toBeLessThan(100);
});

test("MemoryStore validates sweepIntervalMs 32-bit timer upper bound", async () => {
  expect(() => new MemoryStore({ sweepIntervalMs: 2_147_483_648 })).toThrow(
    CacheConfigurationError,
  );
  expect(() => new MemoryStore({ sweepIntervalMs: Number.POSITIVE_INFINITY })).toThrow(
    CacheConfigurationError,
  );
  const valid = new MemoryStore({ sweepIntervalMs: 2_147_483_647 });
  await valid.close();
});

test("MemoryStore rejects invalid configuration and values", async () => {
  expect(() => new MemoryStore({ maxEntries: 0 })).toThrow(CacheConfigurationError);
  expect(() => new MemoryStore({ sweepIntervalMs: -1 })).toThrow(CacheConfigurationError);
  const store = new MemoryStore();
  await expect(store.set("key", "value", { ttl: -1 })).rejects.toBeInstanceOf(
    CacheConfigurationError,
  );
  await expect(store.set("", "value")).rejects.toBeInstanceOf(CacheKeyError);
  await store.clear();
  expect(store.size).toBe(0);
});

test("MemoryStore skips clock and sweep for eternal entries at capacity (O(1) eviction)", async () => {
  let clockCalls = 0;
  const now = 0;
  const store = new MemoryStore({
    maxEntries: 2_000,
    clock: () => {
      clockCalls++;
      return now;
    },
  });

  for (let i = 0; i < 2_000; i++) {
    await store.set(`k:${i}`, String(i));
  }
  expect(clockCalls).toBe(0);

  // 满载后继续写入 2,000 条无 TTL 记录：零时钟调用、零全表扫描，严格 O(1) 淘汰最老项。
  const startedAt = performance.now();
  for (let i = 2_000; i < 4_000; i++) {
    await store.set(`k:${i}`, String(i));
  }
  expect(clockCalls).toBe(0);
  expect(store.size).toBe(2_000);
  expect(store.evictions).toBe(2_000);
  expect(store.expirations).toBe(0);
  expect(await store.has("k:0")).toBe(false);
  expect(await store.has("k:3999")).toBe(true);
  expect(performance.now() - startedAt).toBeLessThan(500);
});

test("MemoryStore maintains #expirableCount accurately and bounds capacity sweep to 64 oldest entries", async () => {
  let clockCalls = 0;
  let now = 0;
  const store = new MemoryStore({
    maxEntries: 80,
    clock: () => {
      clockCalls++;
      return now;
    },
  });

  // 前 70 条为永不过期存活项，第 71 条为会过期的项（位于最老 64 窗口之外）。
  for (let i = 0; i < 70; i++) {
    await store.set(`live:${i}`, "v");
  }
  await store.set("late-expired", "v", { ttl: 10 });
  for (let i = 71; i < 80; i++) {
    await store.set(`tail:${i}`, "v");
  }
  now = 20;
  clockCalls = 0;

  // 满载写入仅检查最老 64 条，不会扫描到第 71 条，因此淘汰 live:0 并保持 O(1)。
  await store.set("new:1", "v");
  expect(clockCalls).toBe(1);
  expect(store.evictions).toBe(1);
  expect(await store.has("live:0")).toBe(false);

  // 覆盖带 TTL 的条目为永不过期后，#expirableCount 归零，后续满载写入再次零时钟调用。
  await store.set("late-expired", "eternal", { ttl: 0 });
  clockCalls = 0;
  await store.set("new:2", "v");
  expect(clockCalls).toBe(0);

  // 删除/淘汰/clear 均准确归零 #expirableCount。
  const small = new MemoryStore({
    maxEntries: 2,
    clock: () => {
      clockCalls++;
      return now;
    },
  });
  await small.set("t1", "1", { ttl: 100 });
  await small.set("t2", "2", { ttl: 100 });
  // 淘汰带 TTL 的 t1，再用无 TTL 的条目占满。
  await small.set("e1", "1");
  await small.del("t2");
  await small.set("e2", "2");
  clockCalls = 0;
  await small.set("e3", "3");
  expect(clockCalls).toBe(0);

  // delByPattern 删除存活的 TTL 条目也会归零 #expirableCount。
  await small.set("p:1", "1", { ttl: 100 });
  expect(await small.delByPattern("p:*")).toBe(1);
  await small.set("e4", "4");
  clockCalls = 0;
  await small.set("e5", "5");
  expect(clockCalls).toBe(0);

  // clear 重置 #expirableCount；定时清理在无 TTL 条目时不读时钟。
  await small.set("p:2", "2", { ttl: 100 });
  await small.clear();
  await small.set("c1", "1");
  await small.set("c2", "2");
  clockCalls = 0;
  await small.set("c3", "3");
  expect(clockCalls).toBe(0);

  // 后台定时 sweep 在表内无 TTL 条目时直接跳过时钟读取。
  let sweepClockCalls = 0;
  const sweeping = new MemoryStore({
    sweepIntervalMs: 5,
    clock: () => {
      sweepClockCalls++;
      return 0;
    },
  });
  await sweeping.set("eternal", "v");
  await Bun.sleep(20);
  expect(sweepClockCalls).toBe(0);
  await sweeping.close();
});

test("MemoryStore uses lazy clock checks for get/has/del/getTtl/getWithTtl", async () => {
  let clockCalls = 0;
  let now = 0;
  const store = new MemoryStore({
    clock: () => {
      clockCalls++;
      return now;
    },
  });

  await store.set("eternal", "v");
  clockCalls = 0;
  expect(await store.get("missing")).toBeUndefined();
  expect(await store.has("missing")).toBe(false);
  expect(await store.del("missing")).toBe(false);
  expect(await store.getTtl("missing")).toBe(0);
  expect(await store.getWithTtl("missing")).toBeUndefined();
  expect(await store.get("eternal")).toBe("v");
  expect(await store.has("eternal")).toBe(true);
  expect(await store.getTtl("eternal")).toBe(-1);
  expect(await store.getWithTtl("eternal")).toEqual({ value: "v", ttl: -1 });
  expect(await store.del("eternal")).toBe(true);
  expect(clockCalls).toBe(0);

  await store.set("ttl", "v", { ttl: 50 });
  clockCalls = 0;
  now = 20;
  expect(await store.getWithTtl("ttl")).toEqual({ value: "v", ttl: 30 });
  expect(clockCalls).toBe(1);

  now = 50;
  clockCalls = 0;
  expect(await store.getWithTtl("ttl")).toBeUndefined();
  expect(clockCalls).toBe(1);
  expect(store.expirations).toBe(1);
});

test("MemoryStore native mget, mset, mdel and getWithTtl support LRU, TTL, lazy clock and validation", async () => {
  let clockCalls = 0;
  let now = 0;
  const store = new MemoryStore({
    maxEntries: 3,
    clock: () => {
      clockCalls++;
      return now;
    },
  });

  expect(await store.mget([])).toEqual([]);
  await store.mset([]);
  expect(await store.mdel([])).toBe(0);

  // 无 TTL 批量写与批量读均不触发时钟调用。
  clockCalls = 0;
  await store.mset([
    { key: "a", value: "1" },
    { key: "b", value: "2" },
    { key: "c", value: "3" },
  ]);
  expect(clockCalls).toBe(0);
  // mget 刷新 a 的 LRU 顺序（b 成为最老项）。
  expect(await store.mget(["a", "missing"])).toEqual(["1", undefined]);
  expect(clockCalls).toBe(0);
  await store.set("d", "4");
  expect(await store.has("b")).toBe(false);
  expect(await store.has("a")).toBe(true);

  // 含 TTL 的批量写仅读取一次时钟；批量读/批量删遇到过期项惰性清理且不计入删除数。
  await store.clear();
  clockCalls = 0;
  await store.mset([
    { key: "k1", value: "v1", ttl: 10 },
    { key: "k2", value: "v2", ttl: 100 },
    { key: "k3", value: "v3" },
  ]);
  expect(clockCalls).toBe(1);

  now = 20;
  clockCalls = 0;
  expect(await store.mget(["k1", "k2", "k3"])).toEqual([undefined, "v2", "v3"]);
  expect(clockCalls).toBe(1);
  expect(store.expirations).toBe(1);

  await store.set("exp", "x", { ttl: 5 });
  now = 30;
  clockCalls = 0;
  expect(await store.mdel(["exp", "k2", "k2", "k3", "absent"])).toBe(2);
  expect(clockCalls).toBe(1);
  expect(store.expirations).toBe(2);

  // mset 前置全量校验，任一项非法时不产生部分写入。
  await expect(
    store.mset([
      { key: "ok", value: "1" },
      { key: "bad", value: "2", ttl: -1 },
    ]),
  ).rejects.toBeInstanceOf(CacheConfigurationError);
  await expect(
    store.mset([
      { key: "ok", value: "1" },
      { key: "", value: "2" },
    ]),
  ).rejects.toBeInstanceOf(CacheKeyError);
  expect(await store.has("ok")).toBe(false);

  // 关闭后原生批量方法与 getWithTtl 均抛出 CacheError。
  await store.close();
  await expect(store.mget(["a"])).rejects.toBeInstanceOf(CacheError);
  await expect(store.mset([{ key: "a", value: "1" }])).rejects.toBeInstanceOf(CacheError);
  await expect(store.mdel(["a"])).rejects.toBeInstanceOf(CacheError);
  await expect(store.getWithTtl("a")).rejects.toBeInstanceOf(CacheError);
});

test("MemoryStore supports maxEntries: Infinity, cloneOnRead, primitive fast path, and mgetWithTtl", async () => {
  const unbounded = new MemoryStore({ maxEntries: Number.POSITIVE_INFINITY });
  await unbounded.set("str", "hello");
  await unbounded.set("num", 42 as unknown as string);
  await unbounded.set("bool", true as unknown as string);
  await unbounded.set("nil", null as unknown as string);
  await unbounded.set("obj", { nested: { count: 1 } } as unknown as string, { ttl: 500 });

  const gotObj1 = (await unbounded.get("obj")) as unknown as { nested: { count: number } };
  gotObj1.nested.count = 999;
  const gotObj2 = (await unbounded.get("obj")) as unknown as { nested: { count: number } };
  expect(gotObj2.nested.count).toBe(1);

  const batch = await unbounded.mgetWithTtl(["str", "obj", "missing"]);
  expect(batch[0]).toEqual({ value: "hello", ttl: -1 });
  expect(batch[1]?.value as unknown).toEqual({ nested: { count: 1 } });
  expect(batch[1]?.ttl).toBeGreaterThan(0);
  expect(batch[2]).toBeUndefined();

  const noClone = new MemoryStore({ cloneOnRead: false });
  await noClone.set("obj", { nested: { count: 1 } } as unknown as string);
  const directRef = (await noClone.get("obj")) as unknown as { nested: { count: number } };
  directRef.nested.count = 7;
  expect(
    ((await noClone.get("obj")) as unknown as { nested: { count: number } }).nested.count,
  ).toBe(7);

  expect(() => new MemoryStore({ cloneOnRead: "yes" as never })).toThrow(CacheConfigurationError);
  expect(() => new MemoryStore({ maxEntries: Number.NaN })).toThrow(CacheConfigurationError);
  await unbounded.close();
  await noClone.close();
});
