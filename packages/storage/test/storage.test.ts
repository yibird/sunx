import { afterEach, describe, expect, test } from "bun:test";
import { createApp, createToken, defineModule, type Application, type Logger } from "@sunxjs/core";
import {
  createStorage,
  createStorageManager,
  MemoryStorageDriver,
  Storage,
  StorageCapabilityError,
  StorageClosedError,
  StorageConfigurationError,
  StorageDriverError,
  StorageError,
  StorageKeyError,
  StorageManager,
  StorageModule,
  StorageNotFoundError,
  StorageSizeLimitError,
  type StorageDriver,
  type StorageObservation,
} from "../index.ts";
import {
  assertValidRange,
  enforceMaxObjectSize,
  getKnownDataSize,
  streamToBytes,
  streamToText,
  toUint8Array,
} from "../src/data.ts";

const apps: Application[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

/** 仅实现最小必需方法的驱动，用于测试 deleteMany/copy 回退路径与未实现 presign。 */
function createMinimalDriver(backing = new MemoryStorageDriver()): StorageDriver {
  return {
    name: "minimal",
    put: (k, d, o) => backing.put(k, d, o),
    get: (k, o) => backing.get(k, o),
    stat: (k) => backing.stat(k),
    exists: (k) => backing.exists(k),
    delete: (k) => backing.delete(k),
    list: (o) => backing.list(o),
  };
}

describe("Storage facade", () => {
  test("validates configuration options", () => {
    expect(() => createStorage(null as unknown as Record<string, unknown>)).toThrow(
      StorageConfigurationError,
    );
    expect(() => createStorage({ maxKeyLength: 0 })).toThrow(StorageConfigurationError);
    expect(() => createStorage({ maxObjectSize: 0 })).toThrow(StorageConfigurationError);
    expect(() => createStorage({ defaultPresignExpiresInSeconds: -1 })).toThrow(
      StorageConfigurationError,
    );
    expect(() => createStorage({ allowLeadingSlash: "yes" as unknown as boolean })).toThrow(
      StorageConfigurationError,
    );
    expect(() => createStorage({ prefix: "../escape" })).toThrow(StorageConfigurationError);
    expect(() => createStorage({ driver: {} as StorageDriver })).toThrow(StorageConfigurationError);
    expect(() => createStorage({ driver: { name: "x" } as StorageDriver })).toThrow(
      StorageConfigurationError,
    );
  });

  test("supports full CRUD, convenience readers, fallback copy/deleteMany, move, listAll, and scope isolation", async () => {
    const backing = new MemoryStorageDriver();
    const storage = createStorage({
      driver: createMinimalDriver(backing),
      prefix: "app",
    });

    expect(storage.driverName).toBe("minimal");
    expect(storage.prefix).toBe("app");
    expect(storage.closed).toBe(false);

    // 写入与便捷读取
    const meta = await storage.put("/docs/config.json", JSON.stringify({ env: "prod" }), {
      contentType: "application/json",
      customMetadata: { source: "test" },
    });
    expect(meta.key).toBe("docs/config.json");
    expect(await backing.exists("app/docs/config.json")).toBe(true);

    expect(await storage.getJson<{ env: string }>("docs/config.json")).toEqual({ env: "prod" });
    expect(await storage.getText("docs/config.json")).toBe('{"env":"prod"}');
    expect((await storage.getBytes("docs/config.json"))?.byteLength).toBe(14);
    expect(await streamToText((await storage.getStream("docs/config.json"))!)).toBe(
      '{"env":"prod"}',
    );
    expect((await storage.getOrThrow("docs/config.json")).metadata.key).toBe("docs/config.json");
    expect((await storage.stat("docs/config.json"))?.key).toBe("docs/config.json");
    expect(await storage.exists("docs/config.json")).toBe(true);

    // 缺失读取与非法 JSON 解析报错
    expect(await storage.get("missing.txt")).toBeUndefined();
    expect(await storage.getBytes("missing.txt")).toBeUndefined();
    expect(await storage.getText("missing.txt")).toBeUndefined();
    expect(await storage.getJson("missing.txt")).toBeUndefined();
    expect(await storage.getStream("missing.txt")).toBeUndefined();
    expect(await storage.stat("missing.txt")).toBeUndefined();
    expect(await storage.exists("missing.txt")).toBe(false);
    await expect(storage.getOrThrow("missing.txt")).rejects.toBeInstanceOf(StorageNotFoundError);

    await storage.put("bad.json", "{not-json");
    await expect(storage.getJson("bad.json")).rejects.toBeInstanceOf(StorageError);

    // 驱动无原生 copy 时自动流式回退
    const copied = await storage.copy("docs/config.json", "docs/config-copy.json", {
      contentType: "application/json; charset=utf-8",
    });
    expect(copied.key).toBe("docs/config-copy.json");
    expect(await storage.getJson("docs/config-copy.json")).toEqual({ env: "prod" });
    await expect(storage.copy("missing.txt", "x.txt")).rejects.toBeInstanceOf(StorageNotFoundError);

    // move：先复制再删源；同 key 移动不误删自身
    const moved = await storage.move("docs/config-copy.json", "docs/config-moved.json");
    expect(moved.key).toBe("docs/config-moved.json");
    expect(await storage.exists("docs/config-copy.json")).toBe(false);
    expect(await storage.exists("docs/config-moved.json")).toBe(true);

    const sameNoOpts = await storage.move("docs/config-moved.json", "docs/config-moved.json");
    expect(sameNoOpts.key).toBe("docs/config-moved.json");
    expect(await storage.exists("docs/config-moved.json")).toBe(true);

    const sameWithOpts = await storage.move("docs/config-moved.json", "docs/config-moved.json", {
      customMetadata: { updated: "true" },
    });
    expect(sameWithOpts.customMetadata).toEqual({ updated: "true" });
    expect(await storage.exists("docs/config-moved.json")).toBe(true);
    await expect(storage.move("missing.txt", "missing.txt")).rejects.toBeInstanceOf(
      StorageNotFoundError,
    );

    // 兄弟前缀隔离：app2 下的数据对 app 不可见
    await backing.put("app2/secret.txt", "other-tenant");
    const allKeys: string[] = [];
    for await (const item of storage.listAll({ limit: 1 })) {
      allKeys.push(item.key);
    }
    expect(allKeys).toEqual(["bad.json", "docs/config-moved.json", "docs/config.json"]);

    // 嵌套 scope() 隔离与独立关闭行为
    const tenantScope = storage.scope("tenants").scope("acme");
    expect(tenantScope.prefix).toBe("app/tenants/acme");
    await tenantScope.put("avatar.png", new Uint8Array([1, 2, 3]));
    expect(await storage.exists("tenants/acme/avatar.png")).toBe(true);
    expect((await tenantScope.list()).objects.map((o) => o.key)).toEqual(["avatar.png"]);
    expect(() => storage.scope("")).toThrow(StorageKeyError);

    // 关闭子视图仅关闭子视图，不影响父 Storage
    await tenantScope.close();
    expect(tenantScope.closed).toBe(true);
    expect(storage.closed).toBe(false);
    await expect(tenantScope.get("avatar.png")).rejects.toBeInstanceOf(StorageClosedError);
    expect(await storage.exists("tenants/acme/avatar.png")).toBe(true);

    // 驱动无原生 deleteMany 时自动回退 + 去重 + 空数组
    expect(await storage.deleteMany([])).toBe(0);
    expect(
      await storage.deleteMany(["bad.json", "bad.json", "docs/config-moved.json", "not-found.txt"]),
    ).toBe(2);
    await expect(storage.deleteMany("bad" as unknown as string[])).rejects.toBeInstanceOf(
      StorageConfigurationError,
    );

    // 驱动未实现 presign 时抛出 StorageCapabilityError
    await expect(storage.presign("docs/config.json")).rejects.toBeInstanceOf(
      StorageCapabilityError,
    );

    // 父 Storage 关闭后，连同未关闭的其他子视图一并失效
    const anotherScope = storage.scope("sub");
    await storage.close();
    expect(storage.closed).toBe(true);
    expect(anotherScope.closed).toBe(true);
    await expect(anotherScope.exists("x.txt")).rejects.toBeInstanceOf(StorageClosedError);
  });

  test("enforces maxObjectSize on buffered, streaming (without unbounded buffering), and copy inputs", async () => {
    const driver = new MemoryStorageDriver();
    const storage = createStorage({ driver, maxObjectSize: 10 });

    // 已知体积输入在上限内直接放行，超限则在到达驱动前拒绝
    const smallMeta = await storage.put("small.txt", "12345");
    expect(smallMeta.size).toBe(5);
    await expect(storage.put("too-big.txt", "01234567890")).rejects.toBeInstanceOf(
      StorageSizeLimitError,
    );
    expect(driver.size).toBe(1);
    await driver.delete("small.txt");

    // 取消流式限额包装流时应将取消原因透传给上游
    let cancelReason: unknown;
    const cancelableSource = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const guarded = enforceMaxObjectSize(cancelableSource, 100) as ReadableStream<Uint8Array>;
    const reader = guarded.getReader();
    await reader.read();
    await reader.cancel("client-disconnected");
    reader.releaseLock();
    expect(cancelReason).toBe("client-disconnected");

    // 校验 Range / Data / 多种流分块类型边界
    expect(() => assertValidRange(null as unknown as { start: number })).toThrow(
      StorageConfigurationError,
    );
    expect(() => getKnownDataSize(42 as unknown as string)).toThrow(StorageConfigurationError);

    const mixedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Int16Array([0x4241]) as unknown as Uint8Array);
        controller.enqueue(new TextEncoder().encode("CD").buffer as unknown as Uint8Array);
        controller.enqueue("EF" as unknown as Uint8Array);
        controller.close();
      },
    });
    expect((await streamToBytes(mixedStream)).byteLength).toBe(6);

    const badChunkStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(123 as unknown as Uint8Array);
        controller.close();
      },
    });
    await expect(streamToBytes(badChunkStream)).rejects.toBeInstanceOf(StorageConfigurationError);

    // 多字节 UTF-8 按字节计：4 个汉字 = 12 字节 > 10
    await expect(storage.put("utf8.txt", "你好世界")).rejects.toBeInstanceOf(StorageSizeLimitError);

    // 流式输入：在第 3 个 4 字节块（累计 12 > 10）立即取消上游，不会拉取后续无限块
    let pulledChunks = 0;
    let canceled = false;
    const hugeStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulledChunks++;
          controller.enqueue(new Uint8Array(4));
        },
        cancel() {
          canceled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    await expect(storage.put("stream-big.bin", hugeStream)).rejects.toBeInstanceOf(
      StorageSizeLimitError,
    );
    expect(pulledChunks).toBe(3);
    expect(canceled).toBe(true);
    expect(driver.size).toBe(0);

    // 合规流式输入在 maxObjectSize 内正常完成（覆盖流式限额包装的正常 EOF 分支）
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const okMeta = await storage.put("stream-ok.bin", okStream);
    expect(okMeta.size).toBe(5);

    // copy 同样受 maxObjectSize 保护（无论原生 copy 还是流式回退）
    await driver.put("oversized-existing.bin", new Uint8Array(20));
    await expect(storage.copy("oversized-existing.bin", "dest.bin")).rejects.toBeInstanceOf(
      StorageSizeLimitError,
    );
    await expect(storage.copy("missing-src.bin", "dest.bin")).rejects.toBeInstanceOf(
      StorageNotFoundError,
    );
    const fallbackStorage = createStorage({
      driver: createMinimalDriver(driver),
      maxObjectSize: 10,
    });
    await expect(
      fallbackStorage.copy("oversized-existing.bin", "dest2.bin"),
    ).rejects.toBeInstanceOf(StorageSizeLimitError);
  });

  test("isolates sync and async observer failures and logger failures, and wraps driver errors", async () => {
    const recorded: StorageObservation[] = [];
    const storage = createStorage({
      driver: new MemoryStorageDriver({
        presign: (key) => `https://signed.local/${key}`,
      }),
      observer: {
        onOperation(obs) {
          recorded.push(obs);
        },
      },
    });

    await storage.put("a.txt", "hello");
    await storage.put("data.json", '{"v":1}');
    await storage.get("a.txt");
    await storage.get("missing.txt");
    await storage.getOrThrow("a.txt");
    await storage.getBytes("a.txt");
    await storage.getBytes("missing.txt");
    await storage.getText("a.txt");
    await storage.getText("missing.txt");
    await storage.getJson("data.json");
    await storage.getJson("missing.txt");
    await storage.getStream("a.txt");
    await storage.getStream("missing.txt");
    await storage.stat("a.txt");
    await storage.stat("missing.txt");
    await storage.exists("a.txt");
    await storage.exists("missing.txt");
    await storage.copy("a.txt", "b.txt");
    await storage.move("b.txt", "c.txt");
    await storage.list();
    await storage.presign("a.txt");
    await storage.deleteMany(["c.txt"]);
    await storage.deleteMany(["missing.txt"]);
    await storage.delete("a.txt");
    await storage.delete("a.txt");
    await storage.close();

    expect(
      recorded.some((r) => r.operation === "put" && r.outcome === "success" && r.bytes === 5),
    ).toBe(true);
    expect(recorded.some((r) => r.operation === "get" && r.outcome === "miss")).toBe(true);
    expect(recorded.some((r) => r.operation === "stat" && r.outcome === "miss")).toBe(true);
    expect(recorded.some((r) => r.operation === "exists" && r.outcome === "miss")).toBe(true);
    expect(recorded.some((r) => r.operation === "copy" && r.outcome === "success")).toBe(true);
    expect(recorded.some((r) => r.operation === "move" && r.outcome === "success")).toBe(true);
    expect(recorded.some((r) => r.operation === "list" && r.outcome === "success")).toBe(true);
    expect(recorded.some((r) => r.operation === "deleteMany" && r.outcome === "success")).toBe(
      true,
    );
    expect(recorded.some((r) => r.operation === "deleteMany" && r.outcome === "miss")).toBe(true);
    expect(recorded.some((r) => r.operation === "presign" && r.outcome === "success")).toBe(true);
    expect(recorded.some((r) => r.operation === "close" && r.outcome === "success")).toBe(true);
    expect(recorded[0]!.driver).toBe("memory");

    // 同步抛错与异步 reject 的 Observer 均不得影响主流程
    const syncThrowStorage = createStorage({
      observer: {
        onOperation() {
          throw new Error("sync-observer-boom");
        },
      },
    });
    await syncThrowStorage.put("ok.txt", "1");
    expect(await syncThrowStorage.getText("ok.txt")).toBe("1");

    const asyncRejectStorage = createStorage({
      observer: {
        async onOperation() {
          throw new Error("async-observer-boom");
        },
      },
    });
    await asyncRejectStorage.put("ok.txt", "2");
    expect(await asyncRejectStorage.getText("ok.txt")).toBe("2");
    await Bun.sleep(10);

    // 底层未知错误包装为 StorageDriverError，同时隔离抛错 Logger
    const throwingLogger: Logger = {
      level: "debug",
      debug() {
        throw new Error("log-fail");
      },
      info() {
        throw new Error("log-fail");
      },
      warn() {
        throw new Error("log-fail");
      },
      error() {
        throw new Error("log-fail");
      },
      child() {
        return throwingLogger;
      },
    };
    const brokenDriver: StorageDriver = {
      name: "broken",
      put: async () => {
        throw new Error("disk-full");
      },
      get: async () => {
        throw new Error("io-read-fail");
      },
      stat: async () => {
        throw new Error("io-stat-fail");
      },
      exists: async () => {
        throw new Error("io-exists-fail");
      },
      delete: async () => {
        throw new Error("io-del-fail");
      },
      list: async () => {
        throw new Error("io-list-fail");
      },
      presign: () => "",
    };
    const faulty = createStorage({ driver: brokenDriver, logger: throwingLogger });

    try {
      await faulty.put("a.txt", "x");
      throw new Error("Expected StorageDriverError");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageDriverError);
      expect((error as StorageDriverError).name).toBe("StorageDriverError");
      expect((error as StorageDriverError).operation).toBe("put");
      expect((error as StorageDriverError).driver).toBe("broken");
      expect(((error as StorageDriverError).cause as Error).message).toBe("disk-full");
    }
    await expect(faulty.get("a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.stat("a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.exists("a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.delete("a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.deleteMany(["a.txt"])).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.copy("a.txt", "b.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.move("a.txt", "a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(faulty.list()).rejects.toBeInstanceOf(StorageDriverError);
    // 驱动返回空 presign 字符串视为驱动错误
    await expect(faulty.presign("a.txt")).rejects.toBeInstanceOf(StorageDriverError);

    // 原生 copy 抛出 StorageNotFoundError 时，Key 应剥离前缀还原为逻辑 Key
    const nativeCopyStorage = createStorage({
      driver: new MemoryStorageDriver(),
      prefix: "ns",
    });
    try {
      await nativeCopyStorage.copy("missing.txt", "dest.txt");
      throw new Error("Expected StorageNotFoundError");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageNotFoundError);
      expect((error as StorageNotFoundError).key).toBe("missing.txt");
    }

    // 便捷读取在底层流中断时包装为 StorageDriverError
    const brokenStreamDriver: StorageDriver = {
      ...createMinimalDriver(),
      async get(key) {
        return {
          body: new ReadableStream({
            start(controller) {
              controller.error(new Error("stream-read-broken"));
            },
          }),
          metadata: { key, size: 10 },
        };
      },
    };
    const brokenStreamStorage = createStorage({ driver: brokenStreamDriver });
    await expect(brokenStreamStorage.getBytes("a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(brokenStreamStorage.getText("a.txt")).rejects.toBeInstanceOf(StorageDriverError);
    await expect(brokenStreamStorage.getJson("a.txt")).rejects.toBeInstanceOf(StorageDriverError);

    // 非法 presign method/expiresIn
    const signedStorage = createStorage({
      driver: new MemoryStorageDriver({ presign: () => "https://ok" }),
    });
    await expect(
      signedStorage.presign("a.txt", { method: "POST" as unknown as "GET" }),
    ).rejects.toBeInstanceOf(StorageConfigurationError);
    await expect(signedStorage.presign("a.txt", { expiresInSeconds: 0 })).rejects.toBeInstanceOf(
      StorageConfigurationError,
    );
  });

  test("tracks driver ownership and enforces idempotent close and post-close StorageClosedError", async () => {
    let externalClosed = 0;
    const externalDriver: StorageDriver = {
      ...createMinimalDriver(),
      close() {
        externalClosed++;
      },
    };

    // 默认不关闭外部传入的驱动
    const unowned = createStorage({ driver: externalDriver });
    await unowned.close();
    await unowned.close(); // 幂等
    expect(externalClosed).toBe(0);
    await expect(unowned.put("a.txt", "1")).rejects.toBeInstanceOf(StorageClosedError);

    // 显式 ownsDriver: true 时关闭外部驱动，且幂等仅关闭一次
    const owned = createStorage({ driver: externalDriver, ownsDriver: true });
    await Promise.all([owned.dispose(), owned.onModuleDestroy(), owned.onApplicationShutdown()]);
    expect(externalClosed).toBe(1);

    // 未提供驱动时内部自动创建的 MemoryStorageDriver 在 close 时清空释放
    const defaultStorage = createStorage();
    await defaultStorage.put("a.txt", "1");
    await defaultStorage.close();
    expect(defaultStorage.closed).toBe(true);
    await expect(defaultStorage.get("a.txt")).rejects.toBeInstanceOf(StorageClosedError);
  });

  test("supports multiple observers with isolated sync/async errors and validates observer config", async () => {
    expect(() => createStorage({ observer: null as unknown as Record<string, never> })).toThrow(
      StorageConfigurationError,
    );
    expect(() =>
      createStorage({ observer: { onOperation: 123 as unknown as () => void } }),
    ).toThrow(StorageConfigurationError);
    expect(() => createStorage({ observers: "bad" as unknown as [] })).toThrow(
      StorageConfigurationError,
    );
    expect(() => createStorage({ observers: [null as unknown as Record<string, never>] })).toThrow(
      StorageConfigurationError,
    );

    const events: string[] = [];
    const storage = createStorage({
      observer: {
        onOperation(obs) {
          events.push(`primary:${obs.operation}:${obs.outcome}`);
        },
      },
      observers: [
        {}, // 省略 onOperation 的空观测器合法且被忽略
        {
          onOperation() {
            throw new Error("sync-boom");
          },
        },
        {
          async onOperation() {
            throw new Error("async-boom");
          },
        },
        {
          onOperation(obs) {
            events.push(`secondary:${obs.operation}:${obs.outcome}`);
          },
        },
      ],
    });

    await storage.put("a.txt", "hello");
    await expect(storage.getOrThrow("missing.txt")).rejects.toBeInstanceOf(StorageNotFoundError);
    const scoped = storage.scope("ns");
    await scoped.put("b.txt", "world");
    await Bun.sleep(10);

    expect(events).toEqual([
      "primary:put:success",
      "secondary:put:success",
      "primary:get:error",
      "secondary:get:error",
      "primary:put:success",
      "secondary:put:success",
    ]);

    // StorageManager 继承合并观测器并允许单盘覆盖
    const managerEvents: string[] = [];
    const diskOverrideEvents: string[] = [];
    const manager = createStorageManager({
      default: "d1",
      observer: {
        onOperation: (obs) => {
          managerEvents.push(`m1:${obs.operation}`);
        },
      },
      observers: [
        {
          onOperation: (obs) => {
            managerEvents.push(`m2:${obs.operation}`);
          },
        },
      ],
      disks: {
        d1: {},
        d2: {
          observer: {
            onOperation: (obs) => {
              diskOverrideEvents.push(`d2:${obs.operation}`);
            },
          },
        },
      },
    });
    await manager.disk("d1").put("x.txt", "1");
    await manager.disk("d2").put("y.txt", "2");
    expect(managerEvents).toEqual(["m1:put", "m2:put"]);
    expect(diskOverrideEvents).toEqual(["d2:put"]);
    await manager.close();
  });

  test("supports standard Symbol.asyncDispose on Storage and StorageManager", async () => {
    let driverClosed = 0;
    const trackedDriver: StorageDriver = {
      ...createMinimalDriver(),
      close() {
        driverClosed++;
      },
    };

    let leakedStorage!: Storage;
    {
      await using storage = createStorage({ driver: trackedDriver, ownsDriver: true });
      leakedStorage = storage;
      await storage.put("hello.txt", "world");
      expect(storage.closed).toBe(false);
    }
    expect(leakedStorage.closed).toBe(true);
    expect(driverClosed).toBe(1);

    let leakedManager!: StorageManager;
    {
      await using manager = createStorageManager({
        disks: { main: { prefix: "m" } },
      });
      leakedManager = manager;
      await manager.default.put("a.txt", "ok");
      expect(manager.closed).toBe(false);
    }
    expect(leakedManager.closed).toBe(true);
    expect(() => leakedManager.default).toThrow(StorageClosedError);
  });

  test("executes fallback Storage.deleteMany with bounded concurrency of 16 and deduplicates keys", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const deletedKeys: string[] = [];
    const backing = new MemoryStorageDriver();
    const delayedDriver: StorageDriver = {
      ...createMinimalDriver(backing),
      async delete(key) {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await Bun.sleep(5);
        const removed = await backing.delete(key);
        if (removed) deletedKeys.push(key);
        inFlight--;
        return removed;
      },
    };

    const storage = createStorage({ driver: delayedDriver, prefix: "batch" });
    const keys: string[] = [];
    for (let i = 0; i < 40; i++) {
      const k = `item-${String(i).padStart(2, "0")}.txt`;
      await storage.put(k, `v${i}`);
      keys.push(k);
    }
    // 加入重复键与不存在键
    const removedCount = await storage.deleteMany([...keys, keys[0]!, keys[1]!, "missing.txt"]);
    expect(removedCount).toBe(40);
    expect(deletedKeys.length).toBe(40);
    expect(peakInFlight).toBe(16);
  });

  test("avoids redundant buffer copies in getBytes/toUint8Array and avoids re-cloning frozen metadata", async () => {
    // 1. 单块 ReadableStream 经过 Storage.getBytes() 直接返回原始 Uint8Array 引用，不做二次拷贝
    const singleChunk = new Uint8Array([10, 20, 30, 40]);
    const preFrozenMeta = Object.freeze({
      key: "zero-copy.bin",
      size: 4,
      contentType: "application/octet-stream",
      customMetadata: Object.freeze({ tag: "v1" }),
    });
    const zeroCopyDriver: StorageDriver = {
      ...createMinimalDriver(),
      async stat() {
        return preFrozenMeta;
      },
      async get() {
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(singleChunk);
              controller.close();
            },
          }),
          metadata: preFrozenMeta,
        };
      },
    };

    const storage = createStorage({ driver: zeroCopyDriver });
    const bytes = await storage.getBytes("zero-copy.bin");
    expect(bytes).toBe(singleChunk);
    // 无前缀且元数据已冻结时直接复用对象，不重复克隆冻结
    expect(await storage.stat("zero-copy.bin")).toBe(preFrozenMeta);

    // 2. toUint8Array 对单块流与多块流均隔离调用方缓冲且正确拼接
    const rawSingle = new Uint8Array([1, 2, 3]);
    const copiedSingle = await toUint8Array(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(rawSingle);
          controller.close();
        },
      }),
    );
    rawSingle[0] = 99;
    expect(Array.from(copiedSingle)).toEqual([1, 2, 3]);

    const copiedMulti = await toUint8Array(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([4, 5]));
          controller.enqueue(new Uint8Array([6, 7, 8]));
          controller.close();
        },
      }),
    );
    expect(Array.from(copiedMulti)).toEqual([4, 5, 6, 7, 8]);

    // 3. 带前缀的 list({ delimiter: "/" }) 正确剥离 objects 与 prefixes
    const prefixed = createStorage({ prefix: "tenant-a" });
    await prefixed.put("dir1/a.txt", "1");
    await prefixed.put("dir2/b.txt", "2");
    await prefixed.put("root.txt", "3");
    const listed = await prefixed.list({ delimiter: "/" });
    expect(listed.objects.map((o) => o.key)).toEqual(["root.txt"]);
    expect(listed.prefixes).toEqual(["dir1/", "dir2/"]);
    // 剥离前缀后也正确复用嵌套冻结元数据并检查超长前缀
    const shortStorage = createStorage({ prefix: "abc", maxKeyLength: 6 });
    await expect(shortStorage.list({ prefix: "1234" })).rejects.toBeInstanceOf(StorageKeyError);
  });
});

describe("StorageManager", () => {
  test("manages named disks, validates configuration, tracks ownership, and aggregates close errors", async () => {
    expect(() => createStorageManager({ disks: {} })).toThrow(StorageConfigurationError);
    expect(() => createStorageManager({ disks: { " bad ": {} } })).toThrow(
      StorageConfigurationError,
    );
    expect(() => createStorageManager({ default: "missing" as never, disks: { a: {} } })).toThrow(
      StorageConfigurationError,
    );
    expect(() => createStorageManager({ disks: { a: {}, b: {} } })).toThrow(
      StorageConfigurationError,
    );
    expect(() =>
      createStorageManager({ disks: { a: null as unknown as Record<string, never> } }),
    ).toThrow(StorageConfigurationError);

    // 单磁盘自动选为默认磁盘
    const single = createStorageManager({ disks: { avatars: { prefix: "av" } } });
    expect(single.defaultName).toBe("avatars");
    expect(single.default.prefix).toBe("av");
    await single.close();

    // 多磁盘存在 "default" 时自动选为默认磁盘，外部 Storage 实例不由管理器关闭
    const externalStorage = createStorage({ prefix: "ext" });
    const manager = createStorageManager({
      disks: {
        default: { prefix: "main" },
        external: externalStorage,
      },
    });
    expect(manager.defaultName).toBe("default");
    expect(manager.has("default")).toBe(true);
    expect(manager.has("unknown")).toBe(false);
    expect(manager.names()).toEqual(["default", "external"]);
    expect(Object.isFrozen(manager.names())).toBe(true);
    expect(() => manager.disk("unknown" as never)).toThrow(StorageConfigurationError);

    await manager.disk().put("a.txt", "main-data");
    await manager.disk("external").put("b.txt", "ext-data");
    expect(await manager.default.getText("a.txt")).toBe("main-data");

    await manager.close();
    await manager.close(); // 幂等
    expect(manager.closed).toBe(true);
    expect(externalStorage.closed).toBe(false); // 外部实例未被关闭
    expect(() => manager.default).toThrow(StorageClosedError);
    expect(() => manager.disk("default")).toThrow(StorageClosedError);
    await externalStorage.close();

    // 多个磁盘关闭失败时聚合成 AggregateError
    const failingCloseDriver: StorageDriver = {
      ...createMinimalDriver(),
      close() {
        throw new Error("close-boom");
      },
    };
    const failingManager = createStorageManager({
      default: "d1",
      disks: {
        d1: { driver: failingCloseDriver, ownsDriver: true },
        d2: { driver: failingCloseDriver, ownsDriver: true },
      },
    });
    await expect(failingManager.dispose()).rejects.toBeInstanceOf(AggregateError);
  });
});

describe("StorageModule", () => {
  test("forRoot single-disk & multi-disk exports Storage and StorageManager and closes on app stop/close", async () => {
    // 1. 单磁盘模式（无参默认内存驱动）
    const singleModule = StorageModule.forRoot();
    const singleApp = createApp({ name: "SingleStorage", imports: [singleModule] });
    apps.push(singleApp);

    await singleApp.init();
    await singleApp.start();
    const singleStorage = singleApp.get(Storage);
    const singleManager = singleApp.get(StorageManager);
    expect(singleManager.default).toBe(singleStorage);
    await singleStorage.put("ping.txt", "pong");
    expect(await singleStorage.getText("ping.txt")).toBe("pong");
    await singleApp.stop();
    expect(singleStorage.closed).toBe(true);
    expect(singleManager.closed).toBe(true);

    // 2. 多磁盘模式
    const multiModule = StorageModule.forRoot({
      default: "avatars",
      disks: {
        avatars: { prefix: "av" },
        exports: { prefix: "exp" },
      },
    });
    const consumer = {
      provide: "consumer",
      inject: [Storage, StorageManager],
      useFactory: (storage: Storage, manager: StorageManager) => ({ storage, manager }),
    };
    const feature = defineModule({
      name: "Feature",
      imports: [multiModule],
      providers: [consumer],
    });
    const app = createApp({ name: "MultiStorage", imports: [feature, multiModule] });
    apps.push(app);

    await app.init();
    await app.start();
    const resolved = app
      .module(feature)
      .get<{ storage: Storage; manager: StorageManager }>("consumer");
    expect(resolved.storage.prefix).toBe("av");
    expect(resolved.manager.disk("exports").prefix).toBe("exp");
    await resolved.manager.disk("exports").put("report.csv", "a,b");
    expect(await resolved.manager.disk("exports").getText("report.csv")).toBe("a,b");

    await app.stop();
    expect(resolved.storage.closed).toBe(true);
    expect(resolved.manager.closed).toBe(true);
  });

  test("forRootAsync builds configuration from DI providers and rolls back cleanly on startup failure", async () => {
    const STORAGE_CFG = createToken<{ prefix: string }>("test:storage-cfg");
    const cfgModule = defineModule({
      name: "StorageCfg",
      providers: [{ provide: STORAGE_CFG, useValue: { prefix: "async-ns" } }],
      exports: [STORAGE_CFG],
    });

    let driverClosed = 0;
    const trackedDriver: StorageDriver = {
      ...createMinimalDriver(),
      close() {
        driverClosed++;
      },
    };

    const storageModule = StorageModule.forRootAsync({
      imports: [cfgModule],
      inject: [STORAGE_CFG],
      useFactory: async (cfg: { prefix: string }) => ({
        driver: trackedDriver,
        prefix: cfg.prefix,
        ownsDriver: true,
      }),
    });

    // 正常异步启动
    const okApp = createApp({ name: "AsyncOk", imports: [storageModule] });
    apps.push(okApp);
    await okApp.init();
    await okApp.start();
    const storage = okApp.get(Storage);
    expect(storage.prefix).toBe("async-ns");
    await storage.put("hello.txt", "world");
    expect(await storage.getText("hello.txt")).toBe("world");
    await okApp.stop();
    await okApp.close();
    expect(driverClosed).toBe(1);

    // 启动回滚测试：另一 Provider 在 onApplicationBootstrap 阶段失败时自动释放已初始化的存储驱动
    driverClosed = 0;
    const rollbackStorageModule = StorageModule.forRoot({
      driver: trackedDriver,
      ownsDriver: true,
    });
    const failingModule = defineModule({
      name: "FailingFeature",
      imports: [rollbackStorageModule],
      providers: [
        {
          provide: "failing-hook",
          inject: [Storage],
          useFactory: (s: Storage) => ({
            storage: s,
            onApplicationBootstrap() {
              throw new Error("bootstrap-failed");
            },
          }),
        },
      ],
    });
    const failApp = createApp({
      name: "RollbackApp",
      imports: [failingModule, rollbackStorageModule],
    });
    apps.push(failApp);
    await failApp.init();
    await expect(failApp.start()).rejects.toThrow("bootstrap-failed");
    await failApp.close();
    expect(driverClosed).toBe(1);
  });

  test("validates forRoot and forRootAsync options eagerly and handles undefined factory return cleanly", async () => {
    // forRoot 外层校验
    expect(() => StorageModule.forRoot(null as unknown as Record<string, never>)).toThrow(
      StorageConfigurationError,
    );
    expect(() => StorageModule.forRoot([] as unknown as Record<string, never>)).toThrow(
      StorageConfigurationError,
    );

    // forRootAsync 外层同步校验
    expect(() =>
      StorageModule.forRootAsync(null as unknown as { useFactory: () => Record<string, never> }),
    ).toThrow(StorageConfigurationError);
    expect(() =>
      StorageModule.forRootAsync([] as unknown as { useFactory: () => Record<string, never> }),
    ).toThrow(StorageConfigurationError);
    expect(() =>
      StorageModule.forRootAsync({} as unknown as { useFactory: () => Record<string, never> }),
    ).toThrow(StorageConfigurationError);
    expect(() =>
      StorageModule.forRootAsync({
        useFactory: () => ({}),
        inject: "bad" as unknown as readonly [],
      }),
    ).toThrow(StorageConfigurationError);
    expect(() =>
      StorageModule.forRootAsync({
        useFactory: () => ({}),
        imports: "bad" as unknown as readonly [],
      }),
    ).toThrow(StorageConfigurationError);

    // useFactory 返回 undefined / null / 非对象时，底层抛出 StorageConfigurationError 而非原始 TypeError
    for (const badReturn of [undefined, null, []]) {
      const badModule = StorageModule.forRootAsync({
        useFactory: async () => badReturn as unknown as Record<string, never>,
      });
      const badApp = createApp({ name: "BadAsyncStorage", imports: [badModule] });
      apps.push(badApp);
      try {
        await badApp.init();
        throw new Error("Expected StorageConfigurationError");
      } catch (error) {
        const rootCause =
          error instanceof StorageConfigurationError ? error : (error as { cause?: unknown }).cause;
        expect(rootCause).toBeInstanceOf(StorageConfigurationError);
        expect((rootCause as StorageConfigurationError).name).toBe("StorageConfigurationError");
      }
    }
  });

  test("wraps logger with packageLogger(logger, 'storage') exactly once across createStorage, StorageManager, and StorageModule", async () => {
    const createSpyLogger = () => {
      const childCalls: Array<{
        readonly depth: number;
        readonly context: Record<string, unknown>;
      }> = [];
      const make = (depth: number): Logger => ({
        level: "debug",
        debug() {},
        info() {},
        warn() {},
        error() {},
        child(ctx) {
          childCalls.push({ depth, context: { ...ctx } });
          return make(depth + 1);
        },
      });
      return { logger: make(0), childCalls };
    };

    // 1. 直接 createStorage
    const spy1 = createSpyLogger();
    const direct = createStorage({ logger: spy1.logger });
    expect(spy1.childCalls).toEqual([{ depth: 0, context: { package: "storage" } }]);
    await direct.close();

    // 2. StorageManager 多磁盘共享根 Logger：仅包裹一次，子磁盘不再重复包裹
    const spy2 = createSpyLogger();
    const mgr = createStorageManager({
      default: "a",
      logger: spy2.logger,
      disks: { a: {}, b: {} },
    });
    expect(spy2.childCalls).toEqual([{ depth: 0, context: { package: "storage" } }]);
    await mgr.close();

    // 3. StorageModule.forRoot 单磁盘模式：仅包裹一次（不出现 module + storage 双重包裹）
    const spy3 = createSpyLogger();
    const appSingle = createApp(
      {
        name: "SingleLoggerWrap",
        imports: [StorageModule.forRoot()],
      },
      { logger: spy3.logger },
    );
    apps.push(appSingle);
    await appSingle.init();
    const storagePackageCalls3 = spy3.childCalls.filter((c) => c.context.package === "storage");
    expect(storagePackageCalls3).toEqual([{ depth: 0, context: { package: "storage" } }]);

    // 4. StorageModule.forRootAsync 多磁盘模式：仅包裹一次
    const spy4 = createSpyLogger();
    const appAsync = createApp(
      {
        name: "AsyncLoggerWrap",
        imports: [
          StorageModule.forRootAsync({
            useFactory: () => ({
              default: "a",
              disks: { a: {}, b: {} },
            }),
          }),
        ],
      },
      { logger: spy4.logger },
    );
    apps.push(appAsync);
    await appAsync.init();
    const storagePackageCalls4 = spy4.childCalls.filter((c) => c.context.package === "storage");
    expect(storagePackageCalls4).toEqual([{ depth: 0, context: { package: "storage" } }]);
  });

  test("Storage.putJson writes JSON with application/json default and pairs with getJson", async () => {
    await using storage = createStorage();
    const meta = await storage.putJson("config/app.json", { theme: "dark", retries: 3 });
    expect(meta.contentType).toBe("application/json; charset=utf-8");
    expect(await storage.getJson<{ theme: string; retries: number }>("config/app.json")).toEqual({
      theme: "dark",
      retries: 3,
    });
    await expect(storage.putJson("bad.json", undefined)).rejects.toThrow(StorageConfigurationError);
  });

  test("forRoot validates options eagerly, forRootAsync accepts optional() dependency, default driver inherits maxKeyLength, and enforceMaxObjectSize acquires reader lazily", async () => {
    expect(() => StorageModule.forRoot({ maxKeyLength: 0 })).toThrow(StorageConfigurationError);
    expect(() => StorageModule.forRoot({ maxKeyLength: null as never })).toThrow(
      StorageConfigurationError,
    );
    expect(() => StorageModule.forRoot({ maxObjectSize: -1 })).toThrow(StorageConfigurationError);
    expect(() => StorageModule.forRoot({ default: "missing", disks: { main: {} } })).toThrow(
      StorageConfigurationError,
    );
    expect(() => StorageModule.forRoot({ disks: {} })).toThrow(StorageConfigurationError);

    const OPT_CFG = createToken<{ prefix: string }>("test:storage-opt");
    const optModule = StorageModule.forRootAsync({
      inject: [{ token: OPT_CFG, optional: true }] as const,
      useFactory: (cfg) => ({ prefix: cfg?.prefix ?? "opt" }),
    });
    const app = createApp({ name: "StorageOptionalDep", imports: [optModule] });
    apps.push(app);
    await app.init();
    expect(app.get(Storage).prefix).toBe("opt");

    // Default MemoryStorageDriver inherits Storage maxKeyLength > 1024
    await using wideStorage = createStorage({ maxKeyLength: 2048 });
    const wideKey = `wide/${"k".repeat(1200)}.bin`;
    await wideStorage.put(wideKey, "ok");
    expect(await wideStorage.getText(wideKey)).toBe("ok");

    // enforceMaxObjectSize acquires reader lazily on pull() and allows cancel() before pull()
    const { enforceMaxObjectSize } = await import("../src/data.ts");
    let readerAcquired = false;
    let cancelled = false;
    const rawSource = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const origGetReader = rawSource.getReader.bind(rawSource);
    rawSource.getReader = ((...args: Parameters<typeof rawSource.getReader>) => {
      readerAcquired = true;
      return origGetReader(...args);
    }) as typeof rawSource.getReader;
    const wrapped = enforceMaxObjectSize(rawSource, 10) as ReadableStream<Uint8Array>;
    expect(readerAcquired).toBe(false);
    await wrapped.cancel("not-needed");
    expect(readerAcquired).toBe(false);
    expect(cancelled).toBe(true);

    // M03: enforceMaxObjectSize releases underlying reader lock when a subsequent pull read rejects
    let step = 0;
    const failingSource = new ReadableStream<Uint8Array>({
      pull(controller) {
        step++;
        if (step === 1) {
          controller.enqueue(new Uint8Array([1, 2]));
          return;
        }
        controller.error(new Error("source-pull-failed"));
      },
    });
    const guarded = enforceMaxObjectSize(failingSource, 100) as ReadableStream<Uint8Array>;
    const reader = guarded.getReader();
    const first = await reader.read();
    expect(first.value).toEqual(new Uint8Array([1, 2]));
    await expect(reader.read()).rejects.toThrow("source-pull-failed");
    reader.releaseLock();
    expect(failingSource.locked).toBe(false);
  });

  test("StorageManager and StorageModule accept bare StorageDriver instances in disks and reject defaultDisk typo", async () => {
    const primaryDriver = new MemoryStorageDriver();
    const tempDriver = new MemoryStorageDriver();

    expect(() =>
      StorageModule.forRoot({
        defaultDisk: "primary",
        disks: { primary: primaryDriver, temp: tempDriver },
      } as never),
    ).toThrow(/Use "default" instead/);

    const app = createApp({
      name: "DirectDriversApp",
      imports: [
        StorageModule.forRoot({
          default: "primary",
          disks: {
            primary: primaryDriver,
            temp: tempDriver,
          },
        }),
      ],
    });
    apps.push(app);
    await app.init();

    const manager = app.get(StorageManager);
    await manager.disk("primary").put("hello.txt", "world");
    expect(await manager.disk("primary").getText("hello.txt")).toBe("world");
    await manager.disk("temp").put("tmp.txt", "ephemeral");
    expect(await manager.disk("temp").getText("tmp.txt")).toBe("ephemeral");
  });
});
