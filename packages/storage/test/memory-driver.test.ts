import { describe, expect, test } from "bun:test";
import {
  MemoryStorageDriver,
  StorageCapabilityError,
  StorageConfigurationError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "../index.ts";
import { bytesToStream, streamToBytes, streamToText } from "../src/data.ts";

describe("MemoryStorageDriver", () => {
  test("validates constructor options", () => {
    expect(() => new MemoryStorageDriver({ name: "" })).toThrow(StorageConfigurationError);
    expect(() => new MemoryStorageDriver({ name: "   " })).toThrow(StorageConfigurationError);
    expect(() => new MemoryStorageDriver({ maxBytes: 0 })).toThrow(StorageConfigurationError);
    expect(() => new MemoryStorageDriver({ maxBytes: -10 })).toThrow(StorageConfigurationError);
    expect(() => new MemoryStorageDriver({ maxObjects: 0 })).toThrow(StorageConfigurationError);
    expect(() => new MemoryStorageDriver({ presign: "bad" as unknown as () => string })).toThrow(
      StorageConfigurationError,
    );
  });

  test("supports all StorageData input types and isolates caller buffers", async () => {
    const driver = new MemoryStorageDriver({ name: "mem-test" });
    expect(driver.name).toBe("mem-test");

    const sourceBytes = new Uint8Array([1, 2, 3, 4]);
    await driver.put("u8.bin", sourceBytes, { customMetadata: { owner: "alice" } });
    // 修改调用方原始数组不应污染已存内容
    sourceBytes[0] = 99;
    const readU8 = await driver.get("u8.bin");
    expect(Array.from(await streamToBytes(readU8!.body))).toEqual([1, 2, 3, 4]);
    expect(readU8!.metadata.customMetadata).toEqual({ owner: "alice" });
    expect(Object.isFrozen(readU8!.metadata)).toBe(true);
    expect(Object.isFrozen(readU8!.metadata.customMetadata)).toBe(true);

    const ab = new ArrayBuffer(3);
    new Uint8Array(ab).set([7, 8, 9]);
    await driver.put("ab.bin", ab);
    expect(Array.from(await streamToBytes((await driver.get("ab.bin"))!.body))).toEqual([7, 8, 9]);

    const view = new Int16Array([258, 515]);
    await driver.put("view.bin", view);
    expect((await driver.stat("view.bin"))?.size).toBe(4);

    const blob = new Blob(["hello blob"], { type: "text/plain" });
    await driver.put("blob.txt", blob);
    expect(await streamToText((await driver.get("blob.txt"))!.body)).toBe("hello blob");

    const stream = bytesToStream(new TextEncoder().encode("stream payload"));
    await driver.put("stream.txt", stream);
    expect(await streamToText((await driver.get("stream.txt"))!.body)).toBe("stream payload");

    expect(driver.size).toBe(5);
    expect(driver.objectCount).toBe(5);
    expect(driver.usedBytes).toBe(4 + 3 + 4 + 10 + 14);

    driver.clear();
    expect(driver.size).toBe(0);
    expect(driver.usedBytes).toBe(0);
  });

  test("enforces maxBytes and maxObjects limits on put and copy", async () => {
    const driver = new MemoryStorageDriver({ maxBytes: 10, maxObjects: 2 });

    await driver.put("a.txt", "12345"); // 5 bytes
    await driver.put("b.txt", "12345"); // 10 bytes, 2 objects

    // 对象数量超限
    await expect(driver.put("c.txt", "x")).rejects.toBeInstanceOf(StorageSizeLimitError);

    // 覆盖已有对象（不增加对象数，且总字节仍在上限内）允许成功
    await driver.put("a.txt", "123"); // 8 bytes total
    expect(driver.usedBytes).toBe(8);

    // 覆盖已有对象但总字节超限
    try {
      await driver.put("a.txt", "123456"); // 5 + 6 = 11 > 10
      throw new Error("Expected StorageSizeLimitError");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageSizeLimitError);
      expect((error as StorageSizeLimitError).name).toBe("StorageSizeLimitError");
      expect((error as StorageSizeLimitError).maxBytes).toBe(10);
      expect((error as StorageSizeLimitError).actualBytes).toBe(11);
    }

    // 流式输入超限时实时拒绝
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
        controller.enqueue(new Uint8Array(4));
        controller.close();
      },
    });
    await expect(driver.put("a.txt", oversizedStream)).rejects.toBeInstanceOf(
      StorageSizeLimitError,
    );
    // 失败后旧对象与容量计数不受破坏
    expect(await streamToText((await driver.get("a.txt"))!.body)).toBe("123");
    expect(driver.usedBytes).toBe(8);

    // copy 受 maxObjects 与 maxBytes 保护
    await expect(driver.copy("a.txt", "c.txt")).rejects.toBeInstanceOf(StorageSizeLimitError);
    await driver.delete("b.txt");
    await driver.put("a.txt", "123456"); // 6 bytes, 1 object
    await expect(driver.copy("a.txt", "b.txt")).rejects.toBeInstanceOf(StorageSizeLimitError); // 12 > 10
  });

  test("supports Range slicing, copy, deleteMany, list pagination/delimiter, and custom presign", async () => {
    const driver = new MemoryStorageDriver();
    await driver.put("range.txt", "abcdefghij");

    expect(
      await streamToText((await driver.get("range.txt", { range: { start: 2, end: 6 } }))!.body),
    ).toBe("cdef");
    expect(await streamToText((await driver.get("range.txt", { range: { start: 7 } }))!.body)).toBe(
      "hij",
    );
    expect(
      (await streamToBytes((await driver.get("range.txt", { range: { start: 4, end: 4 } }))!.body))
        .byteLength,
    ).toBe(0);
    await expect(driver.get("range.txt", { range: { start: -1 } })).rejects.toBeInstanceOf(
      StorageConfigurationError,
    );
    await expect(driver.get("range.txt", { range: { start: 5, end: 3 } })).rejects.toBeInstanceOf(
      StorageConfigurationError,
    );

    // copy 覆盖元数据与缺失源报错
    const copied = await driver.copy("range.txt", "copied.bin", {
      contentType: "application/octet-stream",
      customMetadata: { copied: "yes" },
    });
    expect(copied.contentType).toBe("application/octet-stream");
    expect(copied.customMetadata).toEqual({ copied: "yes" });
    await expect(driver.copy("missing.txt", "x.txt")).rejects.toBeInstanceOf(StorageNotFoundError);

    // list 含 prefix、delimiter 与分页
    await driver.put("logs/2025/a.log", "1");
    await driver.put("logs/2026/b.log", "2");
    await driver.put("logs/root.log", "3");
    const page1 = await driver.list({ prefix: "logs/", delimiter: "/", limit: 2 });
    expect(page1.truncated).toBe(true);
    expect(page1.prefixes).toEqual(["logs/2025/", "logs/2026/"]);
    expect(page1.objects).toEqual([]);
    const page2 = await driver.list({
      prefix: "logs/",
      delimiter: "/",
      limit: 2,
      cursor: page1.cursor,
    });
    expect(page2.truncated).toBe(false);
    expect(page2.objects.map((o) => o.key)).toEqual(["logs/root.log"]);

    await expect(driver.list({ cursor: "invalid-cursor" })).rejects.toBeInstanceOf(
      StorageConfigurationError,
    );
    await expect(driver.list({ limit: 0 })).rejects.toBeInstanceOf(StorageConfigurationError);

    // 未配置 presign 时抛出 StorageCapabilityError
    expect(() => driver.presign("range.txt")).toThrow(StorageCapabilityError);

    // 自定义 presign 回调
    const signedDriver = new MemoryStorageDriver({
      presign: async (key, opts) => `https://mem.local/${key}?m=${opts?.method ?? "GET"}`,
    });
    expect(await signedDriver.presign("a/b.txt", { method: "PUT" })).toBe(
      "https://mem.local/a/b.txt?m=PUT",
    );

    expect(await driver.deleteMany(["range.txt", "copied.bin", "none.txt"])).toBe(2);
    driver.close();
    expect(driver.size).toBe(0);
  });

  test("supports custom maxKeyLength > 1024 and keeps lazily-sorted list index accurate across mutations", async () => {
    const driver = new MemoryStorageDriver({ maxKeyLength: 2048 });
    const longKey = `deep/${"a".repeat(1200)}.txt`;
    await driver.put(longKey, "long-ok");
    expect((await driver.stat(longKey))?.size).toBe(7);
    await driver.delete(longKey);

    await driver.put("c.txt", "3");
    await driver.put("a.txt", "1");
    await driver.put("b.txt", "2");
    const p1 = await driver.list({ limit: 2 });
    expect(p1.objects.map((o) => o.key)).toEqual(["a.txt", "b.txt"]);
    expect(p1.truncated).toBe(true);

    // Overwrite existing key (index stays valid) + insert earlier key + delete middle key
    await driver.put("a.txt", "11");
    await driver.put("0.txt", "0");
    await driver.delete("b.txt");
    const all = await driver.list({ limit: 10 });
    expect(all.objects.map((o) => o.key)).toEqual(["0.txt", "a.txt", "c.txt"]);
    expect(all.truncated).toBe(false);
    const p2 = await driver.list({ limit: 2, cursor: p1.cursor });
    expect(p2.objects.map((o) => o.key)).toEqual(["c.txt"]);
  });
});
