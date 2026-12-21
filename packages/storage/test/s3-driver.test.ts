import { describe, expect, test } from "bun:test";
import {
  S3StorageDriver,
  StorageCapabilityError,
  StorageConfigurationError,
  type S3ClientLike,
  type S3FileLike,
  type S3ListResponseLike,
  type S3StatsLike,
  type S3WriterLike,
} from "../index.ts";
import {
  bytesToStream,
  computeEtag,
  concatBytes,
  streamToBytes,
  streamToText,
} from "../src/data.ts";
import { verifyStorageDriverContract } from "../src/testing/contracts.ts";

interface MockStoredObject {
  bytes: Uint8Array;
  type: string;
  etag: string;
  lastModified: Date;
}

/** 完整实现 S3ClientLike 的内存 Mock，用于零网络验证 S3StorageDriver 的全部读写、Range、分片、分页与签名分支。 */
function createMockS3Client() {
  const objects = new Map<string, MockStoredObject>();
  const writeCalls: Array<{ path: string; options?: Bun.S3Options }> = [];
  const writerCalls: Array<{ path: string; options?: Bun.S3Options; abortedError?: Error }> = [];
  const sliceCalls: Array<{ path: string; begin?: number; end?: number }> = [];
  const listCalls: Array<Bun.S3ListObjectsOptions | null | undefined> = [];
  const presignCalls: Array<{ path: string; options?: Bun.S3FilePresignOptions }> = [];
  const existsCalls: string[] = [];
  const deleteCalls: string[] = [];
  const streamCalls: string[] = [];
  let customStatError: unknown;

  function toBytes(
    data: string | Uint8Array | ArrayBuffer | Blob,
  ): Promise<Uint8Array> | Uint8Array {
    if (typeof data === "string") return new TextEncoder().encode(data);
    if (data instanceof Uint8Array) return data.slice();
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    return data.arrayBuffer().then((ab) => new Uint8Array(ab));
  }

  function createFileHandle(key: string, sliceStart?: number, sliceEnd?: number): S3FileLike {
    return {
      slice(begin?: number, end?: number): S3FileLike {
        sliceCalls.push({ path: key, begin, end });
        return createFileHandle(key, begin, end);
      },
      writer(options?: Bun.S3Options): S3WriterLike {
        const record: { path: string; options?: Bun.S3Options; abortedError?: Error } = {
          path: key,
          options,
        };
        writerCalls.push(record);
        const chunks: Uint8Array[] = [];
        let total = 0;
        return {
          write(chunk) {
            const bytes =
              typeof chunk === "string"
                ? new TextEncoder().encode(chunk)
                : chunk instanceof Uint8Array
                  ? chunk.slice()
                  : new Uint8Array(chunk.slice(0));
            chunks.push(bytes);
            total += bytes.byteLength;
            return bytes.byteLength;
          },
          flush() {
            return total;
          },
          end(error?: Error) {
            if (error) {
              record.abortedError = error;
              return 0;
            }
            const merged = concatBytes(chunks, total);
            objects.set(key, {
              bytes: merged,
              type: options?.type ?? "application/octet-stream",
              etag: computeEtag(merged),
              lastModified: new Date(),
            });
            return total;
          },
        };
      },
      stream(): ReadableStream<Uint8Array> {
        streamCalls.push(key);
        const item = objects.get(key);
        if (!item) {
          return new ReadableStream({
            start(controller) {
              controller.error(Object.assign(new Error("NoSuchKey"), { code: "NoSuchKey" }));
            },
          });
        }
        const sliced =
          sliceStart === undefined && sliceEnd === undefined
            ? item.bytes
            : item.bytes.subarray(sliceStart, sliceEnd);
        return bytesToStream(sliced);
      },
      async exists(): Promise<boolean> {
        return objects.has(key);
      },
      async stat(): Promise<S3StatsLike> {
        return client.stat(key);
      },
      async delete(): Promise<void> {
        objects.delete(key);
      },
      presign(options?: Bun.S3FilePresignOptions): string {
        return client.presign(key, options);
      },
    };
  }

  const client: S3ClientLike = {
    file(key: string): S3FileLike {
      return createFileHandle(key);
    },
    async write(key, data, options): Promise<number> {
      writeCalls.push({ path: key, options });
      const bytes = await toBytes(data);
      objects.set(key, {
        bytes,
        type: options?.type ?? "application/octet-stream",
        etag: computeEtag(bytes),
        lastModified: new Date(),
      });
      return bytes.byteLength;
    },
    async stat(key): Promise<S3StatsLike> {
      if (customStatError !== undefined) {
        const err = customStatError;
        customStatError = undefined;
        throw err;
      }
      const item = objects.get(key);
      if (!item) {
        throw Object.assign(new Error("NoSuchKey"), { code: "NoSuchKey", status: 404 });
      }
      return {
        size: item.bytes.byteLength,
        lastModified: item.lastModified,
        etag: item.etag,
        type: item.type,
      };
    },
    async exists(key): Promise<boolean> {
      existsCalls.push(key);
      return objects.has(key);
    },
    async delete(key): Promise<void> {
      deleteCalls.push(key);
      objects.delete(key);
    },
    async list(input): Promise<S3ListResponseLike> {
      listCalls.push(input);
      const prefix = input?.prefix ?? "";
      const delimiter = input?.delimiter ?? "";
      const maxKeys = input?.maxKeys ?? 1000;
      const after = input?.continuationToken;

      const entries: Array<
        | { kind: "object"; sortKey: string; obj: MockStoredObject }
        | { kind: "prefix"; sortKey: string }
      > = [];
      const seenPrefixes = new Set<string>();

      for (const [k, obj] of objects.entries()) {
        if (prefix && !k.startsWith(prefix)) continue;
        if (delimiter) {
          const rest = k.slice(prefix.length);
          const idx = rest.indexOf(delimiter);
          if (idx !== -1) {
            const common = prefix + rest.slice(0, idx + delimiter.length);
            if (!seenPrefixes.has(common)) {
              seenPrefixes.add(common);
              entries.push({ kind: "prefix", sortKey: common });
            }
            continue;
          }
        }
        entries.push({ kind: "object", sortKey: k, obj });
      }

      entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
      const filtered = after ? entries.filter((e) => e.sortKey > after) : entries;
      const isTruncated = filtered.length > maxKeys;
      const page = isTruncated ? filtered.slice(0, maxKeys) : filtered;
      const nextContinuationToken =
        isTruncated && page.length > 0 ? page[page.length - 1]!.sortKey : undefined;

      const contents = page
        .filter((e): e is Extract<typeof e, { kind: "object" }> => e.kind === "object")
        .map((e) => ({
          key: e.sortKey,
          size: e.obj.bytes.byteLength,
          eTag: e.obj.etag,
          lastModified: e.obj.lastModified.toISOString(),
        }));
      const commonPrefixes = page
        .filter((e): e is Extract<typeof e, { kind: "prefix" }> => e.kind === "prefix")
        .map((e) => ({ prefix: e.sortKey }));

      return {
        contents,
        commonPrefixes,
        isTruncated,
        nextContinuationToken,
      };
    },
    presign(key, options): string {
      presignCalls.push({ path: key, options });
      const method = options?.method ?? "GET";
      const expires = options?.expiresIn ?? 900;
      const acl = options?.acl ? `&acl=${options.acl}` : "";
      const type = options?.type ? `&type=${encodeURIComponent(options.type)}` : "";
      const disp = options?.contentDisposition
        ? `&disp=${encodeURIComponent(options.contentDisposition)}`
        : "";
      return `https://mock-s3.local/bucket/${key}?method=${method}&expires=${expires}${acl}${type}${disp}`;
    },
  };

  return {
    client,
    objects,
    writeCalls,
    writerCalls,
    sliceCalls,
    listCalls,
    presignCalls,
    existsCalls,
    deleteCalls,
    streamCalls,
    setNextStatError(err: unknown) {
      customStatError = err;
    },
  };
}

describe("S3StorageDriver", () => {
  test("validates constructor options and tracks client ownership", () => {
    expect(() => new S3StorageDriver({ name: "" })).toThrow(StorageConfigurationError);
    expect(() => new S3StorageDriver({ partSize: 0 })).toThrow(StorageConfigurationError);
    expect(() => new S3StorageDriver({ queueSize: -1 })).toThrow(StorageConfigurationError);
    expect(() => new S3StorageDriver({ retry: -1 })).toThrow(StorageConfigurationError);
    expect(
      () => new S3StorageDriver({ skipExistenceCheckOnDelete: "yes" as unknown as boolean }),
    ).toThrow(StorageConfigurationError);
    expect(() => new S3StorageDriver({ client: {} as S3ClientLike })).toThrow(
      StorageConfigurationError,
    );

    const mock = createMockS3Client();
    const injected = new S3StorageDriver({ client: mock.client, name: "r2" });
    expect(injected.name).toBe("r2");
    expect(injected.ownsClient).toBe(false);
    injected.close();
  });

  test("handles buffered put, streaming writer put (and abort on error), Range slice, stat 404 variants, list, and presign", async () => {
    const mock = createMockS3Client();
    const driver = new S3StorageDriver({
      client: mock.client,
      acl: "private",
      storageClass: "STANDARD_IA",
      partSize: 5 * 1024 * 1024,
      queueSize: 4,
      retry: 2,
      requestPayer: true,
    });

    // 1. Buffered writes (string, Uint8Array, ArrayBufferView, Blob)
    await expect(
      driver.put("docs/meta.json", '{"ok":true}', { customMetadata: { version: "1" } }),
    ).rejects.toBeInstanceOf(StorageCapabilityError);
    const meta1 = await driver.put("docs/a.json", '{"ok":true}', {
      contentDisposition: 'attachment; filename="a.json"',
      contentEncoding: "identity",
      acl: "public-read",
    });
    expect(meta1.size).toBe(11);
    expect(meta1.contentType).toBe("application/json; charset=utf-8");
    expect(meta1.customMetadata).toBeUndefined();
    expect(mock.writeCalls[0]?.options).toMatchObject({
      type: "application/json; charset=utf-8",
      acl: "public-read",
      contentDisposition: 'attachment; filename="a.json"',
      contentEncoding: "identity",
      storageClass: "STANDARD_IA",
      partSize: 5 * 1024 * 1024,
      queueSize: 4,
      retry: 2,
      requestPayer: true,
    });

    // 非 Uint8Array 的 ArrayBufferView（如 Int16Array）自动零拷贝包装写入
    await driver.put("bin/view.bin", new Int16Array([1, 2]));
    expect((await driver.stat("bin/view.bin"))?.size).toBe(4);

    // 2. Streaming multipart upload via file.writer()
    const chunksStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello "));
        controller.enqueue(new TextEncoder().encode("streaming s3"));
        controller.close();
      },
    });
    const streamMeta = await driver.put("streams/msg.txt", chunksStream);
    expect(streamMeta.size).toBe(18);
    expect(mock.writerCalls.length).toBe(1);
    expect(mock.writerCalls[0]?.abortedError).toBeUndefined();

    // 流上传中途失败应调用 writer.end(error) 中止分片上传
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("half"));
        controller.error(new Error("upload-source-broken"));
      },
    });
    await expect(driver.put("streams/broken.txt", brokenStream)).rejects.toThrow(
      "upload-source-broken",
    );
    expect(mock.writerCalls[1]?.abortedError?.message).toBe("upload-source-broken");
    expect(await driver.exists("streams/broken.txt")).toBe(false);

    // 3. get & Range via file.slice()
    const full = await driver.get("streams/msg.txt");
    expect(await streamToText(full!.body)).toBe("hello streaming s3");

    const range = await driver.get("streams/msg.txt", { range: { start: 6, end: 15 } });
    expect(await streamToText(range!.body)).toBe("streaming");
    expect(mock.sliceCalls[0]).toEqual({ path: "streams/msg.txt", begin: 6, end: 15 });

    const tail = await driver.get("streams/msg.txt", { range: { start: 16 } });
    expect(await streamToText(tail!.body)).toBe("s3");
    expect(mock.sliceCalls[1]).toEqual({ path: "streams/msg.txt", begin: 16, end: undefined });

    // 空范围直接返回 0 字节空流；单 RTT 越界 Range 直接请求 slice 并在 416 / EOF 时返回空流
    const emptyRange = await driver.get("streams/msg.txt", { range: { start: 4, end: 4 } });
    expect((await streamToBytes(emptyRange!.body)).byteLength).toBe(0);
    const oobRange = await driver.get("streams/msg.txt", { range: { start: 999 } });
    expect((await streamToBytes(oobRange!.body)).byteLength).toBe(0);
    expect(mock.sliceCalls.length).toBe(3);

    // 4. stat 各类 404 错误映射为 undefined，非 404 错误透传抛出
    const notFoundVariants: unknown[] = [
      Object.assign(new Error("missing"), { code: "ERR_S3_NO_SUCH_KEY" }),
      Object.assign(new Error("missing"), { name: "NotFound" }),
      Object.assign(new Error("missing"), { statusCode: 404 }),
      Object.assign(new Error("missing"), { $metadata: { httpStatusCode: 404 } }),
    ];
    for (const err of notFoundVariants) {
      mock.setNextStatError(err);
      expect(await driver.stat("any.txt")).toBeUndefined();
    }
    mock.setNextStatError(
      Object.assign(new Error("AccessDenied"), { code: "AccessDenied", status: 403 }),
    );
    await expect(driver.stat("any.txt")).rejects.toThrow("AccessDenied");

    // 5. list 映射 continuationToken / commonPrefixes / isTruncated
    await driver.put("media/a.png", "1");
    await driver.put("media/b.png", "2");
    await driver.put("media/sub/c.png", "3");
    const page1 = await driver.list({ prefix: "media/", delimiter: "/", limit: 2 });
    expect(page1.truncated).toBe(true);
    expect(page1.objects.map((o) => o.key)).toEqual(["media/a.png", "media/b.png"]);
    expect(page1.cursor).toBe("media/b.png");

    const page2 = await driver.list({
      prefix: "media/",
      delimiter: "/",
      limit: 2,
      cursor: page1.cursor,
    });
    expect(page2.truncated).toBe(false);
    expect(page2.prefixes).toEqual(["media/sub/"]);
    expect(page2.cursor).toBeUndefined();

    // 6. presign 映射方法、有效期、ACL、contentType、contentDisposition
    const url = driver.presign("media/a.png", {
      method: "PUT",
      expiresInSeconds: 180,
      acl: "public-read",
      contentType: "image/png",
      contentDisposition: "inline",
    });
    expect(url).toContain("method=PUT");
    expect(url).toContain("expires=180");
    expect(url).toContain("acl=public-read");
    expect(url).toContain("type=image%2Fpng");
    expect(url).toContain("disp=inline");

    expect(() => driver.presign("media/a.png", { method: "PATCH" as unknown as "GET" })).toThrow(
      StorageConfigurationError,
    );
    expect(() => driver.presign("media/a.png", { expiresInSeconds: 0 })).toThrow(
      StorageConfigurationError,
    );

    // 7. delete 诚实返回存在与否
    expect(await driver.delete("media/a.png")).toBe(true);
    expect(await driver.delete("media/a.png")).toBe(false);
    expect(await driver.deleteMany([])).toBe(0);

    // 8. 0 字节对象 get() 走单 RTT stream()，不先发 HEAD stat() 请求
    await driver.put("empty.bin", new Uint8Array(0));
    const streamCountBefore = mock.streamCalls.length;
    const emptyRead = await driver.get("empty.bin");
    expect((await streamToBytes(emptyRead!.body)).byteLength).toBe(0);
    expect(mock.streamCalls.length).toBe(streamCountBefore + 1);
  });

  test("honors custom maxKeyLength, allows empty customMetadata, aborts writer on error, and does single-RTT get()", async () => {
    const mock = createMockS3Client();
    let abortedReason: unknown;
    let endCalls = 0;
    let statCalls = 0;
    let mode: "ok" | "not-found" | "range-416" = "ok";
    const clientWithAbort: S3ClientLike = {
      ...mock.client,
      async stat(key) {
        statCalls++;
        return mock.client.stat(key);
      },
      file(key) {
        const base = mock.client.file(key);
        return {
          ...base,
          writer(options) {
            const w = base.writer(options);
            return {
              ...w,
              end(error) {
                endCalls++;
                return w.end(error);
              },
              abort(reason) {
                abortedReason = reason;
              },
            };
          },
          stream() {
            if (mode === "not-found") {
              return new ReadableStream({
                start(controller) {
                  controller.error(Object.assign(new Error("NoSuchKey"), { code: "NoSuchKey" }));
                },
              });
            }
            if (mode === "range-416") {
              return new ReadableStream({
                start(controller) {
                  controller.error(
                    Object.assign(new Error("InvalidRange"), {
                      code: "InvalidRange",
                      statusCode: 416,
                    }),
                  );
                },
              });
            }
            return base.stream();
          },
        };
      },
    };
    const driver = new S3StorageDriver({ client: clientWithAbort, maxKeyLength: 2048 });
    const longKey = `s3/${"x".repeat(1200)}.txt`;
    const emptyMetaPut = await driver.put(longKey, "hello", { customMetadata: {} });
    expect(emptyMetaPut.size).toBe(5);
    expect(emptyMetaPut.customMetadata).toBeUndefined();

    // Streaming error calls writer.abort() instead of committing via writer.end()
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("stream-boom"));
      },
    });
    await expect(driver.put("streams/abort.txt", failingStream)).rejects.toThrow("stream-boom");
    expect((abortedReason as Error).message).toBe("stream-boom");
    expect(endCalls).toBe(0);

    // Single-RTT get(): 0 stat calls for hit, 404 -> undefined, 416 range -> empty stream
    statCalls = 0;
    const hit = await driver.get(longKey);
    expect(await streamToText(hit!.body)).toBe("hello");
    expect(statCalls).toBe(0);

    mode = "not-found";
    expect(await driver.get("missing.txt")).toBeUndefined();
    expect(statCalls).toBe(0);

    mode = "range-416";
    const r416 = await driver.get(longKey, { range: { start: 999 } });
    expect((await streamToBytes(r416!.body)).byteLength).toBe(0);
    expect(statCalls).toBe(0);
  });

  test("supports skipExistenceCheckOnDelete and bounded-concurrency deleteMany with deduplication", async () => {
    const mock = createMockS3Client();
    const fastDeleteDriver = new S3StorageDriver({
      client: mock.client,
      skipExistenceCheckOnDelete: true,
    });

    await fastDeleteDriver.put("a.txt", "1");
    await fastDeleteDriver.put("b.txt", "2");
    mock.existsCalls.length = 0;
    mock.deleteCalls.length = 0;

    // 跳过 HEAD 存在性检查：0 次 exists，直接发 DELETE
    expect(await fastDeleteDriver.delete("a.txt")).toBe(true);
    expect(await fastDeleteDriver.delete("missing.txt")).toBe(true);
    expect(mock.existsCalls.length).toBe(0);
    expect(mock.deleteCalls).toEqual(["a.txt", "missing.txt"]);

    // 验证 deleteMany 并发上限（<= 16 且并发执行）与重复键去重
    let inFlight = 0;
    let peakInFlight = 0;
    const delayedClient: S3ClientLike = {
      ...mock.client,
      async delete(key) {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await Bun.sleep(5);
        await mock.client.delete(key);
        inFlight--;
      },
    };
    const concurrentDriver = new S3StorageDriver({ client: delayedClient });
    const keys: string[] = [];
    for (let i = 0; i < 36; i++) {
      const k = `obj-${i}.txt`;
      await concurrentDriver.put(k, `v${i}`);
      keys.push(k);
    }
    // 传入重复键，确保并发下不重复计数
    const deleted = await concurrentDriver.deleteMany([...keys, keys[0]!, keys[1]!, "absent.txt"]);
    expect(deleted).toBe(36);
    expect(peakInFlight).toBe(16);
  });

  test("passes verifyStorageDriverContract with mock S3 client", async () => {
    const mock = createMockS3Client();
    const driver = new S3StorageDriver({ client: mock.client });
    await verifyStorageDriverContract(driver, { presign: true, close: true });
  });

  test("constructs real Bun.S3Client and generates real SigV4 presigned URL offline", () => {
    const driver = new S3StorageDriver({
      bucket: "test-bucket",
      region: "us-east-1",
      endpoint: "https://s3.us-east-1.amazonaws.com",
      accessKeyId: "AKIAEXAMPLEKEY",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      virtualHostedStyle: false,
    });
    expect(driver.name).toBe("s3");
    expect(driver.ownsClient).toBe(true);

    const downloadUrl = driver.presign("avatars/user-1.png", {
      method: "GET",
      expiresInSeconds: 600,
    });
    expect(downloadUrl).toStartWith("https://");
    expect(downloadUrl).toContain("avatars/user-1.png");
    expect(downloadUrl).toContain("X-Amz-Signature=");
    expect(downloadUrl).toContain("X-Amz-Expires=600");

    const uploadUrl = driver.presign("uploads/doc.pdf", {
      method: "PUT",
      expiresInSeconds: 300,
      contentType: "application/pdf",
      acl: "private",
    });
    expect(uploadUrl).toStartWith("https://");
    expect(uploadUrl).toContain("uploads/doc.pdf");
    expect(uploadUrl).toContain("X-Amz-Signature=");

    driver.close();
  });
});
