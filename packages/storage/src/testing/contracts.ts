import type { StorageDriver } from "../contracts.ts";
import { bytesToStream, streamToBytes, streamToJson, streamToText } from "../data.ts";
import { STORAGE_ERROR_CODES, StorageCapabilityError } from "../errors.ts";

/**
 * 第三方或内置 `StorageDriver` 的契约测试选项。
 * 函数不依赖任何特定测试框架：在任意测试中 `await` 即可，失败时抛出携带用例名的 `Error`。
 */
export interface StorageDriverContractOptions {
  /** 本次运行使用的路径前缀（不含尾斜杠）；默认随机生成，避免污染已有数据。 */
  readonly prefix?: string;
  /** 是否验证可选 `presign()`；设为 `true` 强制要求返回 URL，`false` 跳过，省略时自动探测（抛出 `StorageCapabilityError` 视为合规）。 */
  readonly presign?: boolean;
  /** 是否验证可选原生 `copy()`；默认在驱动实现 `copy` 时验证。 */
  readonly copy?: boolean;
  /** 是否验证可选原生 `deleteMany()`；默认在驱动实现 `deleteMany` 时验证。 */
  readonly deleteMany?: boolean;
  /** 是否调用并验证可选 `close()`；默认 `false`。 */
  readonly close?: boolean;
}

const KIND = "StorageDriver";

function contractError(caseName: string, message: string): never {
  throw new Error(`${KIND} contract failed [${caseName}]: ${message}`);
}

function assertEqual<T>(caseName: string, actual: T, expected: T): void {
  if (!Object.is(actual, expected)) {
    contractError(caseName, `expected ${String(expected)}, received ${String(actual)}`);
  }
}

function assertTrue(caseName: string, value: boolean, message: string): void {
  if (!value) contractError(caseName, message);
}

function normalizeContractPrefix(prefix: string | undefined): string {
  const raw = prefix ?? `sunx-contract/${crypto.randomUUID()}`;
  return raw.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * 验证 `StorageDriver` 的核心读写契约：
 * `put` / `get`（bytes/text/json/stream/range） / `stat` / `exists` / `delete` / `deleteMany` /
 * `copy` / `list`（前缀、分隔符与游标分页） / 空文件 / 覆盖写 / 缺失语义 / 可选 `presign` 与 `close`。
 */
export async function verifyStorageDriverContract(
  driver: StorageDriver,
  options: StorageDriverContractOptions = {},
): Promise<void> {
  const prefix = normalizeContractPrefix(options.prefix);
  const key = (name: string): string => `${prefix}/${name}`;
  const copyEnabled = options.copy ?? typeof driver.copy === "function";
  const deleteManyEnabled = options.deleteMany ?? typeof driver.deleteMany === "function";

  try {
    // 1. 不存在对象的语义
    const missingKey = key("missing.txt");
    assertEqual("get missing", await driver.get(missingKey), undefined);
    assertEqual("stat missing", await driver.stat(missingKey), undefined);
    assertEqual("exists missing", await driver.exists(missingKey), false);
    assertEqual("delete missing", await driver.delete(missingKey), false);

    // 2. 文本写入、元数据与覆盖写
    const textKey = key("hello.txt");
    const putMeta = await driver.put(textKey, "hello sunx", {
      contentType: "text/plain; charset=utf-8",
    });
    assertEqual("put key", putMeta.key, textKey);
    assertEqual("put size", putMeta.size, 10);
    assertEqual("exists after put", await driver.exists(textKey), true);

    const statMeta = await driver.stat(textKey);
    assertTrue("stat after put", statMeta !== undefined, "expected stat metadata to exist");
    assertEqual("stat key", statMeta!.key, textKey);
    assertEqual("stat size", statMeta!.size, 10);

    const textResult = await driver.get(textKey);
    assertTrue("get text result", textResult !== undefined, "expected get() to return object");
    assertEqual("get text body", await streamToText(textResult!.body), "hello sunx");

    // 覆盖写
    const overwriteMeta = await driver.put(textKey, "updated content!");
    assertEqual("overwrite size", overwriteMeta.size, 16);
    const overwriteResult = await driver.get(textKey);
    assertEqual("overwrite body", await streamToText(overwriteResult!.body), "updated content!");

    // 3. 空对象（0 字节）
    const emptyKey = key("empty.bin");
    const emptyMeta = await driver.put(emptyKey, new Uint8Array(0));
    assertEqual("empty put size", emptyMeta.size, 0);
    assertEqual("empty exists", await driver.exists(emptyKey), true);
    const emptyStat = await driver.stat(emptyKey);
    assertEqual("empty stat size", emptyStat?.size, 0);
    const emptyRead = await driver.get(emptyKey);
    assertTrue("empty get", emptyRead !== undefined, "expected empty object to be readable");
    assertEqual("empty bytes length", (await streamToBytes(emptyRead!.body)).byteLength, 0);

    // 4. 二进制 bytes / JSON / ReadableStream 写入与读取
    const binKey = key("binary.bin");
    const binaryPayload = new Uint8Array([0, 1, 2, 3, 253, 254, 255]);
    await driver.put(binKey, binaryPayload);
    const binRead = await driver.get(binKey);
    const binBytes = await streamToBytes(binRead!.body);
    assertEqual("binary length", binBytes.byteLength, binaryPayload.byteLength);
    assertTrue(
      "binary content",
      binBytes.every((byte, idx) => byte === binaryPayload[idx]),
      "binary payload mismatch",
    );

    const jsonKey = key("data.json");
    const payloadObj = { ok: true, count: 42, tags: ["sunx", "storage"] };
    await driver.put(jsonKey, JSON.stringify(payloadObj), { contentType: "application/json" });
    const jsonRead = await driver.get(jsonKey);
    assertEqual(
      "json content",
      JSON.stringify(await streamToJson(jsonRead!.body)),
      JSON.stringify(payloadObj),
    );

    const streamKey = key("streamed.txt");
    const streamData = bytesToStream(new TextEncoder().encode("0123456789abcdef"));
    const streamMeta = await driver.put(streamKey, streamData);
    assertEqual("stream put size", streamMeta.size, 16);

    // 5. Range 切片读取
    const rangeMid = await driver.get(streamKey, { range: { start: 4, end: 10 } });
    assertEqual("range start..end", await streamToText(rangeMid!.body), "456789");

    const rangeTail = await driver.get(streamKey, { range: { start: 10 } });
    assertEqual("range start..eof", await streamToText(rangeTail!.body), "abcdef");

    const rangeEmpty = await driver.get(streamKey, { range: { start: 5, end: 5 } });
    assertEqual("range empty slice", (await streamToBytes(rangeEmpty!.body)).byteLength, 0);

    const rangeOob = await driver.get(streamKey, { range: { start: 100 } });
    assertEqual("range past eof", (await streamToBytes(rangeOob!.body)).byteLength, 0);

    // 6. 原生 copy()
    if (copyEnabled) {
      if (typeof driver.copy !== "function") {
        contractError(
          "copy availability",
          "copy option is enabled but driver does not implement copy()",
        );
      }
      const copiedKey = key("copied.txt");
      const copiedMeta = await driver.copy(streamKey, copiedKey);
      assertEqual("copy key", copiedMeta.key, copiedKey);
      assertEqual("copy size", copiedMeta.size, 16);
      const copiedRead = await driver.get(copiedKey);
      assertEqual("copy body", await streamToText(copiedRead!.body), "0123456789abcdef");

      let missingCopyFailed = false;
      try {
        await driver.copy(key("no-such-source.txt"), key("unused-dest.txt"));
      } catch {
        missingCopyFailed = true;
      }
      assertTrue(
        "copy missing source throws",
        missingCopyFailed,
        "expected copy() of missing source to throw",
      );
      await driver.delete(copiedKey);
    }

    // 7. list()：前缀、分隔符与游标分页
    const listBase = `${prefix}/list`;
    const listKeys = [
      `${listBase}/a.txt`,
      `${listBase}/b.txt`,
      `${listBase}/dir1/c.txt`,
      `${listBase}/dir1/d.txt`,
      `${listBase}/dir2/e.txt`,
    ];
    for (const itemKey of listKeys) {
      await driver.put(itemKey, itemKey);
    }

    const delimited = await driver.list({ prefix: `${listBase}/`, delimiter: "/" });
    assertEqual(
      "list delimiter objects",
      JSON.stringify(delimited.objects.map((o) => o.key)),
      JSON.stringify([`${listBase}/a.txt`, `${listBase}/b.txt`]),
    );
    assertEqual(
      "list delimiter prefixes",
      JSON.stringify(delimited.prefixes),
      JSON.stringify([`${listBase}/dir1/`, `${listBase}/dir2/`]),
    );

    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      pages++;
      if (pages > 20)
        contractError("list pagination", "pagination exceeded safety iteration bound");
      const page = await driver.list({ prefix: `${listBase}/`, limit: 2, cursor });
      assertTrue(
        "list page limit",
        page.objects.length <= 2,
        `expected <= 2 items, got ${page.objects.length}`,
      );
      for (const obj of page.objects) collected.push(obj.key);
      if (!page.truncated) break;
      assertTrue(
        "list page cursor",
        typeof page.cursor === "string" && page.cursor.length > 0,
        "truncated page missing cursor",
      );
      cursor = page.cursor;
    }
    assertEqual("list paginated total", JSON.stringify(collected), JSON.stringify(listKeys));
    assertTrue(
      "list paginated multiple pages",
      pages >= 3,
      `expected >= 3 pages for 5 items with limit 2, got ${pages}`,
    );

    // 8. delete & deleteMany
    assertEqual("delete existing", await driver.delete(textKey), true);
    assertEqual("delete twice", await driver.delete(textKey), false);
    assertEqual("exists after delete", await driver.exists(textKey), false);

    if (deleteManyEnabled) {
      if (typeof driver.deleteMany !== "function") {
        contractError(
          "deleteMany availability",
          "deleteMany option is enabled but driver does not implement deleteMany()",
        );
      }
      const removed = await driver.deleteMany([emptyKey, binKey, key("already-gone.txt")]);
      assertEqual("deleteMany count", removed, 2);
      assertEqual("deleteMany removed emptyKey", await driver.exists(emptyKey), false);
      assertEqual("deleteMany removed binKey", await driver.exists(binKey), false);
    }

    // 9. 可选 presign
    if (options.presign === true) {
      if (typeof driver.presign !== "function") {
        contractError(
          "presign availability",
          "presign option is enabled but driver does not implement presign()",
        );
      }
      const getUrl = await driver.presign(streamKey, { method: "GET", expiresInSeconds: 60 });
      assertTrue(
        "presign GET url",
        typeof getUrl === "string" && getUrl.length > 0,
        "expected non-empty GET presign URL",
      );
      const putUrl = await driver.presign(key("upload.bin"), {
        method: "PUT",
        expiresInSeconds: 60,
      });
      assertTrue(
        "presign PUT url",
        typeof putUrl === "string" && putUrl.length > 0,
        "expected non-empty PUT presign URL",
      );
    } else if (options.presign === undefined && typeof driver.presign === "function") {
      try {
        const url = await driver.presign(streamKey, { method: "GET", expiresInSeconds: 60 });
        assertTrue(
          "presign auto url",
          typeof url === "string" && url.length > 0,
          "expected non-empty presign URL",
        );
      } catch (error) {
        const isCapability =
          error instanceof StorageCapabilityError ||
          (typeof error === "object" &&
            error !== null &&
            (error as { code?: unknown }).code === STORAGE_ERROR_CODES.Capability);
        if (!isCapability) {
          throw error;
        }
      }
    }

    // 10. 可选 close
    if (options.close) {
      if (typeof driver.close !== "function") {
        contractError(
          "close availability",
          "close option is enabled but driver does not implement close()",
        );
      }
      await driver.close();
    }
  } finally {
    // 清理本次契约测试创建的所有测试对象，忽略已关闭或清理异常。
    try {
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const page = await driver.list({ prefix: `${prefix}/`, limit: 100, cursor });
        for (const obj of page.objects) {
          await driver.delete(obj.key);
        }
        if (!page.truncated || !page.cursor || page.cursor === cursor) break;
        cursor = page.cursor;
      }
    } catch {
      // 清理失败不掩盖原始契约测试错误。
    }
  }
}
