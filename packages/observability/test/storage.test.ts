import { expect, test } from "bun:test";
import {
  createStorage,
  MemoryStorageDriver,
  STORAGE_ERROR_CODES,
  StorageDriverError,
  StorageNotFoundError,
  type StorageObservation,
} from "@sunx/storage";
import { storageTelemetry, type Telemetry, type TelemetryAttributes } from "../index.ts";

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

const observation = (value: Partial<StorageObservation>): StorageObservation => ({
  operation: "get",
  driver: "memory",
  outcome: "success",
  durationMs: 3,
  ...value,
});

test("storageTelemetry forwards operations, durations, bytes, driver fallback and error.code", () => {
  const { telemetry, counters, histograms } = records();
  const observer = storageTelemetry(telemetry);

  observer.onOperation!(
    observation({ operation: "put", outcome: "success", durationMs: 5, bytes: 128 }),
  );
  observer.onOperation!(
    observation({ operation: "put", outcome: "success", durationMs: 0, bytes: 0 }),
  );
  observer.onOperation!(observation({ operation: "get", outcome: "miss", durationMs: 2 }));

  // 空字符串 driver 降级为 <unknown>
  observer.onOperation!(
    observation({ operation: "stat", driver: "", outcome: "miss", durationMs: 1 }),
  );

  // 普通 Error、StorageError、空 code 与非对象错误
  observer.onOperation!(
    observation({ operation: "get", outcome: "error", error: new Error("boom") }),
  );
  observer.onOperation!(
    observation({
      operation: "get",
      outcome: "error",
      error: new StorageNotFoundError("avatars/a.png"),
    }),
  );
  observer.onOperation!(
    observation({
      operation: "put",
      outcome: "error",
      error: new StorageDriverError("put", "s3"),
    }),
  );
  observer.onOperation!(
    observation({ operation: "delete", outcome: "error", error: { code: "" } }),
  );
  observer.onOperation!(observation({ operation: "delete", outcome: "error", error: "raw-error" }));
  observer.onOperation!(observation({ operation: "delete", outcome: "error", error: null }));

  // 负数 / NaN / Infinity 的 durationMs 与 bytes 均不写入直方图
  observer.onOperation!(
    observation({ operation: "list", outcome: "success", durationMs: -1, bytes: -5 }),
  );
  observer.onOperation!(
    observation({
      operation: "list",
      outcome: "success",
      durationMs: Number.NaN,
      bytes: Number.NaN,
    }),
  );
  observer.onOperation!(
    observation({
      operation: "list",
      outcome: "success",
      durationMs: Number.POSITIVE_INFINITY,
      bytes: Number.POSITIVE_INFINITY,
    }),
  );

  expect(counters).toContainEqual({
    name: "storage.operations",
    value: 1,
    attributes: {
      "storage.operation": "put",
      "storage.driver": "memory",
      "storage.outcome": "success",
    },
  });
  expect(counters).toContainEqual({
    name: "storage.operations",
    value: 1,
    attributes: {
      "storage.operation": "get",
      "storage.driver": "memory",
      "storage.outcome": "miss",
    },
  });
  expect(counters).toContainEqual({
    name: "storage.operations",
    value: 1,
    attributes: {
      "storage.operation": "stat",
      "storage.driver": "<unknown>",
      "storage.outcome": "miss",
    },
  });
  expect(counters).toContainEqual({
    name: "storage.errors",
    value: 1,
    attributes: {
      "storage.operation": "get",
      "storage.driver": "memory",
      "storage.outcome": "error",
    },
  });
  expect(counters).toContainEqual({
    name: "storage.errors",
    value: 1,
    attributes: {
      "storage.operation": "get",
      "storage.driver": "memory",
      "storage.outcome": "error",
      "error.code": STORAGE_ERROR_CODES.NotFound,
    },
  });
  expect(counters).toContainEqual({
    name: "storage.errors",
    value: 1,
    attributes: {
      "storage.operation": "put",
      "storage.driver": "memory",
      "storage.outcome": "error",
      "error.code": STORAGE_ERROR_CODES.Driver,
    },
  });
  expect(
    counters.filter(
      (c) => c.name === "storage.errors" && c.attributes?.["storage.operation"] === "delete",
    ),
  ).toEqual([
    {
      name: "storage.errors",
      value: 1,
      attributes: {
        "storage.operation": "delete",
        "storage.driver": "memory",
        "storage.outcome": "error",
      },
    },
    {
      name: "storage.errors",
      value: 1,
      attributes: {
        "storage.operation": "delete",
        "storage.driver": "memory",
        "storage.outcome": "error",
      },
    },
    {
      name: "storage.errors",
      value: 1,
      attributes: {
        "storage.operation": "delete",
        "storage.driver": "memory",
        "storage.outcome": "error",
      },
    },
  ]);

  expect(histograms).toContainEqual({
    name: "storage.operation.duration",
    value: 5,
    attributes: {
      "storage.operation": "put",
      "storage.driver": "memory",
      "storage.outcome": "success",
    },
  });
  expect(histograms).toContainEqual({
    name: "storage.operation.bytes",
    value: 128,
    attributes: {
      "storage.operation": "put",
      "storage.driver": "memory",
      "storage.outcome": "success",
    },
  });
  // 0ms 耗时与 0 字节空对象均合法写入直方图
  expect(histograms).toContainEqual({
    name: "storage.operation.duration",
    value: 0,
    attributes: {
      "storage.operation": "put",
      "storage.driver": "memory",
      "storage.outcome": "success",
    },
  });
  expect(histograms).toContainEqual({
    name: "storage.operation.bytes",
    value: 0,
    attributes: {
      "storage.operation": "put",
      "storage.driver": "memory",
      "storage.outcome": "success",
    },
  });
  // miss 未携带 bytes 时不记录 storage.operation.bytes
  expect(
    histograms.filter(
      (h) => h.name === "storage.operation.bytes" && h.attributes?.["storage.outcome"] === "miss",
    ),
  ).toHaveLength(0);
  // 非法数值均被过滤
  expect(histograms.filter((h) => h.attributes?.["storage.operation"] === "list")).toHaveLength(0);
});

test("storageTelemetry supports StorageTelemetryOptions disk and custom attributes precedence", () => {
  const { telemetry, counters, histograms } = records();
  const mutableAttrs: Record<string, string> = {
    "storage.region": "cn-east",
    "storage.disk": "should-not-overwrite",
    "storage.operation": "should-not-overwrite",
    "storage.driver": "should-not-overwrite",
    "storage.outcome": "should-not-overwrite",
    "error.code": "should-not-overwrite",
  };
  const observer = storageTelemetry(telemetry, {
    disk: "avatars",
    attributes: mutableAttrs,
  });
  // 初始化后的外部变更不会污染快照
  mutableAttrs["storage.region"] = "mutated";

  observer.onOperation!(
    observation({ operation: "put", driver: "s3", outcome: "success", durationMs: 7, bytes: 64 }),
  );
  observer.onOperation!(
    observation({
      operation: "get",
      driver: "s3",
      outcome: "error",
      durationMs: 4,
      error: new StorageNotFoundError("avatars/missing.png"),
    }),
  );

  expect(counters).toContainEqual({
    name: "storage.operations",
    value: 1,
    attributes: {
      "storage.region": "cn-east",
      "storage.disk": "avatars",
      "storage.operation": "put",
      "storage.driver": "s3",
      "storage.outcome": "success",
      "error.code": "should-not-overwrite",
    },
  });
  expect(histograms).toContainEqual({
    name: "storage.operation.bytes",
    value: 64,
    attributes: {
      "storage.region": "cn-east",
      "storage.disk": "avatars",
      "storage.operation": "put",
      "storage.driver": "s3",
      "storage.outcome": "success",
      "error.code": "should-not-overwrite",
    },
  });
  expect(counters).toContainEqual({
    name: "storage.errors",
    value: 1,
    attributes: {
      "storage.region": "cn-east",
      "storage.disk": "avatars",
      "storage.operation": "get",
      "storage.driver": "s3",
      "storage.outcome": "error",
      "error.code": STORAGE_ERROR_CODES.NotFound,
    },
  });

  // 空字符串 disk 视为未配置；仅传入 attributes 也能正常工作
  const { telemetry: t2, counters: c2 } = records();
  const observer2 = storageTelemetry(t2, { disk: "", attributes: { tier: "cold" } });
  observer2.onOperation!(observation({ operation: "get", driver: "local", outcome: "miss" }));
  expect(c2[0]!.attributes).toEqual({
    tier: "cold",
    "storage.operation": "get",
    "storage.driver": "local",
    "storage.outcome": "miss",
  });

  // 仅传入 disk（无 attributes）也能正常工作
  const { telemetry: t3, counters: c3 } = records();
  const observer3 = storageTelemetry(t3, { disk: "exports" });
  observer3.onOperation!(
    observation({ operation: "delete", driver: "memory", outcome: "success" }),
  );
  expect(c3[0]!.attributes).toEqual({
    "storage.disk": "exports",
    "storage.operation": "delete",
    "storage.driver": "memory",
    "storage.outcome": "success",
  });
});

test("storageTelemetry supports partial Telemetry and isolates sync/async adapter failures", async () => {
  // 空对象适配器不抛错
  const noopObserver = storageTelemetry({});
  expect(() =>
    noopObserver.onOperation!(observation({ outcome: "error", bytes: 10 })),
  ).not.toThrow();

  // 同步抛错适配器
  const syncObserver = storageTelemetry({
    counter() {
      throw new Error("adapter");
    },
    histogram() {
      throw new Error("adapter");
    },
  });
  expect(() =>
    syncObserver.onOperation!(observation({ outcome: "error", bytes: 10 })),
  ).not.toThrow();

  // 异步拒绝适配器不触发 unhandledRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const asyncObserver = storageTelemetry({
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    });
    asyncObserver.onOperation!(
      observation({ outcome: "error", bytes: 42, error: new StorageNotFoundError("secret.txt") }),
    );
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("storageTelemetry integrates with real @sunx/storage createStorage() and MemoryStorageDriver", async () => {
  const { telemetry, counters, histograms } = records();
  const storage = createStorage({
    driver: new MemoryStorageDriver(),
    observer: storageTelemetry(telemetry, { disk: "uploads" }),
  });

  try {
    // put 写入 11 字节对象
    const meta = await storage.put("users/secret-avatar.png", "hello world");
    expect(meta.size).toBe(11);

    expect(counters).toContainEqual({
      name: "storage.operations",
      value: 1,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "put",
        "storage.driver": "memory",
        "storage.outcome": "success",
      },
    });
    expect(histograms).toContainEqual({
      name: "storage.operation.bytes",
      value: 11,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "put",
        "storage.driver": "memory",
        "storage.outcome": "success",
      },
    });

    // get 命中
    const found = await storage.get("users/secret-avatar.png");
    expect(found).toBeDefined();
    await found!.body.cancel();
    expect(counters).toContainEqual({
      name: "storage.operations",
      value: 1,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "get",
        "storage.driver": "memory",
        "storage.outcome": "success",
      },
    });
    expect(histograms).toContainEqual({
      name: "storage.operation.bytes",
      value: 11,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "get",
        "storage.driver": "memory",
        "storage.outcome": "success",
      },
    });

    // get 未命中
    expect(await storage.get("users/missing-file.png")).toBeUndefined();
    expect(counters).toContainEqual({
      name: "storage.operations",
      value: 1,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "get",
        "storage.driver": "memory",
        "storage.outcome": "miss",
      },
    });

    // getOrThrow 抛出真实 StorageNotFoundError（SXT7003）
    await expect(storage.getOrThrow("users/missing-file.png")).rejects.toBeInstanceOf(
      StorageNotFoundError,
    );
    expect(counters).toContainEqual({
      name: "storage.operations",
      value: 1,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "get",
        "storage.driver": "memory",
        "storage.outcome": "error",
      },
    });
    expect(counters).toContainEqual({
      name: "storage.errors",
      value: 1,
      attributes: {
        "storage.disk": "uploads",
        "storage.operation": "get",
        "storage.driver": "memory",
        "storage.outcome": "error",
        "error.code": STORAGE_ERROR_CODES.NotFound,
      },
    });

    // 确保所有操作都记录了非负耗时，且绝不泄漏原始对象 Key
    expect(histograms.filter((h) => h.name === "storage.operation.duration")).toHaveLength(4);
    for (const entry of [...counters, ...histograms]) {
      const serialized = JSON.stringify(entry.attributes);
      expect(serialized).not.toContain("secret-avatar.png");
      expect(serialized).not.toContain("missing-file.png");
    }
  } finally {
    await storage.close();
  }
});
