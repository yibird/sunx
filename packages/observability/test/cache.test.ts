import { expect, test } from "bun:test";
import { CacheKeyError, CacheStoreError, createCache, type CacheObservation } from "@sunxjs/cache";
import { cacheTelemetry, type Telemetry, type TelemetryAttributes } from "../index.ts";

function records() {
  const counters: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const histograms: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const telemetry: Telemetry = {
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };
  return { telemetry, counters, histograms };
}

const observation = (value: Partial<CacheObservation>): CacheObservation => ({
  operation: "get",
  outcome: "hit",
  durationMs: 3,
  ...value,
});

test("cacheTelemetry forwards operations, durations and error.type as metrics", () => {
  const { telemetry, counters, histograms } = records();
  const observer = cacheTelemetry(telemetry);

  observer.onOperation!(observation({}));
  observer.onOperation!(observation({ operation: "set", outcome: "success", durationMs: 5 }));

  const plainError = new Error("boom");
  observer.onOperation!(observation({ operation: "get", outcome: "error", error: plainError }));

  const storeError = new CacheStoreError("get", "remote");
  observer.onOperation!(observation({ operation: "get", outcome: "error", error: storeError }));

  // 空 name 与非对象错误不应产出 error.type 属性
  observer.onOperation!(observation({ operation: "del", outcome: "error", error: { name: "" } }));
  observer.onOperation!(observation({ operation: "del", outcome: "error", error: "raw-error" }));

  // 负数 / NaN / Infinity 耗时不记录到直方图
  observer.onOperation!(observation({ operation: "has", outcome: "hit", durationMs: -1 }));
  observer.onOperation!(observation({ operation: "has", outcome: "miss", durationMs: Number.NaN }));
  observer.onOperation!(
    observation({ operation: "has", outcome: "hit", durationMs: Number.POSITIVE_INFINITY }),
  );

  expect(counters).toContainEqual({
    name: "cache.operations",
    value: 1,
    attributes: { "cache.operation": "get", "cache.outcome": "hit" },
  });
  expect(counters).toContainEqual({
    name: "cache.errors",
    value: 1,
    attributes: {
      "cache.operation": "get",
      "cache.outcome": "error",
      "error.type": "Error",
    },
  });
  expect(counters).toContainEqual({
    name: "cache.errors",
    value: 1,
    attributes: {
      "cache.operation": "get",
      "cache.outcome": "error",
      "error.type": "CacheStoreError",
    },
  });
  expect(counters).toContainEqual({
    name: "cache.errors",
    value: 1,
    attributes: { "cache.operation": "del", "cache.outcome": "error" },
  });
  expect(histograms).toContainEqual({
    name: "cache.operation.duration",
    value: 5,
    attributes: { "cache.operation": "set", "cache.outcome": "success" },
  });
  expect(histograms.filter((h) => h.attributes?.["cache.operation"] === "has")).toHaveLength(0);
});

test("cacheTelemetry supports CacheTelemetryOptions namespace and custom attributes", () => {
  const { telemetry, counters, histograms } = records();
  const mutableAttrs: Record<string, string> = {
    "cache.tier": "l1+l2",
    "cache.operation": "should-not-overwrite",
    "cache.namespace": "should-not-overwrite",
  };
  const observer = cacheTelemetry(telemetry, {
    namespace: "users",
    attributes: mutableAttrs,
  });
  // 初始化后的外部变更不会污染快照
  mutableAttrs["cache.tier"] = "mutated";

  observer.onOperation!(observation({ operation: "get", outcome: "miss", durationMs: 2 }));
  observer.onOperation!(
    observation({
      operation: "set",
      outcome: "error",
      durationMs: 4,
      error: new CacheKeyError("invalid key"),
    }),
  );

  expect(counters).toContainEqual({
    name: "cache.operations",
    value: 1,
    attributes: {
      "cache.tier": "l1+l2",
      "cache.namespace": "users",
      "cache.operation": "get",
      "cache.outcome": "miss",
    },
  });
  expect(histograms).toContainEqual({
    name: "cache.operation.duration",
    value: 2,
    attributes: {
      "cache.tier": "l1+l2",
      "cache.namespace": "users",
      "cache.operation": "get",
      "cache.outcome": "miss",
    },
  });
  expect(counters).toContainEqual({
    name: "cache.errors",
    value: 1,
    attributes: {
      "cache.tier": "l1+l2",
      "cache.namespace": "users",
      "cache.operation": "set",
      "cache.outcome": "error",
      "error.type": "CacheKeyError",
    },
  });

  // 空字符串 namespace 视为未配置；仅传入 attributes 也能正常工作
  const { telemetry: t2, counters: c2 } = records();
  const observer2 = cacheTelemetry(t2, { namespace: "", attributes: { region: "cn" } });
  observer2.onOperation!(observation({ operation: "get", outcome: "hit" }));
  expect(c2[0]!.attributes).toEqual({
    region: "cn",
    "cache.operation": "get",
    "cache.outcome": "hit",
  });
});

test("cacheTelemetry supports partial Telemetry and isolates sync/async adapter failures", async () => {
  // 空对象适配器不抛错
  const noopObserver = cacheTelemetry({});
  expect(() => noopObserver.onOperation!(observation({ outcome: "error" }))).not.toThrow();

  // 同步抛错适配器
  const syncObserver = cacheTelemetry({
    counter() {
      throw new Error("adapter");
    },
    histogram() {
      throw new Error("adapter");
    },
  });
  expect(() => syncObserver.onOperation!(observation({ outcome: "error" }))).not.toThrow();

  // 异步拒绝适配器不触发 unhandledRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const asyncObserver = cacheTelemetry({
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    });
    asyncObserver.onOperation!(observation({ outcome: "error", error: new CacheKeyError("bad") }));
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("cacheTelemetry integrates with real @sunxjs/cache createCache() and getOrSet()", async () => {
  const { telemetry, counters, histograms } = records();
  const cache = await createCache({
    namespace: "orders",
    observer: cacheTelemetry(telemetry, { namespace: "orders" }),
  });

  try {
    // 首次 getOrSet：1 次 get:miss + 1 次 set:success
    const first = await cache.getOrSet("order-1", async () => ({ total: 99 }));
    expect(first).toEqual({ total: 99 });

    const coldGets = counters.filter(
      (c) =>
        c.name === "cache.operations" &&
        c.attributes?.["cache.operation"] === "get" &&
        c.attributes?.["cache.outcome"] === "miss",
    );
    expect(coldGets).toHaveLength(1);
    expect(coldGets[0]!.attributes).toEqual({
      "cache.namespace": "orders",
      "cache.operation": "get",
      "cache.outcome": "miss",
    });
    expect(counters).toContainEqual({
      name: "cache.operations",
      value: 1,
      attributes: {
        "cache.namespace": "orders",
        "cache.operation": "set",
        "cache.outcome": "success",
      },
    });

    // 第二次 getOrSet：直接命中 get:hit，不再触发 set
    const second = await cache.getOrSet("order-1", async () => ({ total: 0 }));
    expect(second).toEqual({ total: 99 });
    expect(counters).toContainEqual({
      name: "cache.operations",
      value: 1,
      attributes: {
        "cache.namespace": "orders",
        "cache.operation": "get",
        "cache.outcome": "hit",
      },
    });

    // 非法 Key 触发真实 CacheKeyError，cache.errors 自动附带 error.type
    await expect(cache.get("")).rejects.toBeInstanceOf(CacheKeyError);
    expect(counters).toContainEqual({
      name: "cache.errors",
      value: 1,
      attributes: {
        "cache.namespace": "orders",
        "cache.operation": "get",
        "cache.outcome": "error",
        "error.type": "CacheKeyError",
      },
    });

    // 确保任何指标标签中都不会泄漏业务 Key
    for (const entry of [...counters, ...histograms]) {
      expect(JSON.stringify(entry.attributes)).not.toContain("order-1");
    }
  } finally {
    await cache.close();
  }
});
