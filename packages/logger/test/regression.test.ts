import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpContext, StateKey } from "@sunxjs/http";
import {
  createSanitizer,
  createStructuredLogger,
  FileTransport,
  LoggerConfigurationError,
  MemoryTransport,
  serializeError,
  StreamTransport,
} from "../index.ts";
import { httpLogging } from "../src/http.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sunx-logger-reg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@sunxjs/logger regressions", () => {
  it("FileTransport counts #inFlightBytes in maxBufferBytes, pre-encodes UTF-8, and re-queues failed batches", async () => {
    const dir = await makeTempDir();
    const targetPath = join(dir, "inflight.log");

    // 1. UTF-8 多字节字节计数与 #inFlightBytes 反压校验：
    // 在首次 flush 尚未结束期间继续写入，使 #queuedBytes + #inFlightBytes + bytes > maxBufferBytes。
    const errors: unknown[] = [];
    const transport = new FileTransport({
      path: targetPath,
      highWaterMark: 40,
      maxBufferBytes: 80,
      flushIntervalMs: 0,
      onError: (err) => errors.push(err),
    });

    const entry = {
      timestamp: "2026-12-21T00:00:00.000Z",
      level: "info" as const,
      message: "test",
      context: {},
    };
    // "你好世界" 12 UTF-8 bytes + padding => 45 bytes (> highWaterMark=40，立即启动 #drainLoop，进入 #inFlightBytes)
    transport.write(`你好世界-${"x".repeat(32)}`, entry);
    // 再写入 45 bytes：若未计入 #inFlightBytes (45)，0 + 45 <= 80 会被错误放行；计入后 45 + 45 = 90 > 80 必须丢弃。
    transport.write(`再次写入-${"y".repeat(32)}`, entry);
    expect(transport.droppedCount).toBe(1);
    expect(errors.length).toBe(1);
    await transport.close();

    const written = await readFile(targetPath, "utf8");
    expect(written).toContain("你好世界-");
    expect(written).not.toContain("再次写入-");

    // 2. 写入失败（目标路径被目录占用）时将未落盘批次放回队首；待目录移除恢复正常后重试刷盘不丢数据。
    const retryPath = join(dir, "recoverable.log");
    const retryErrors: unknown[] = [];
    const retryTransport = new FileTransport({
      path: retryPath,
      highWaterMark: 1024,
      maxBufferBytes: 4096,
      flushIntervalMs: 0,
      mkdir: false,
      onError: (err) => retryErrors.push(err),
    });
    // 指向不存在目录（mkdir: false）触发首次 open 失败
    const badSubPath = join(dir, "missing-dir", "app.log");
    const recoverable = new FileTransport({
      path: badSubPath,
      highWaterMark: 1024,
      maxBufferBytes: 4096,
      flushIntervalMs: 0,
      mkdir: false,
      onError: (err) => retryErrors.push(err),
    });
    recoverable.write("persist-after-recovery", entry);
    await expect(recoverable.flush()).rejects.toThrow();
    expect(retryErrors.length).toBe(1);
    expect(recoverable.droppedCount).toBe(0);

    // 修复缺失目录后再次 flush，之前失败的批次应完整落盘且无丢失。
    await rm(retryPath, { force: true }).catch(() => {});
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, "missing-dir"), { recursive: true });
    await writeFile(badSubPath, "", "utf8");
    await recoverable.flush();
    await recoverable.close();
    await retryTransport.close();

    expect(await readFile(badSubPath, "utf8")).toBe("persist-after-recovery\n");
  });

  it("StreamTransport enforces maxBufferBytes backpressure and droppedCount", async () => {
    expect(() => new StreamTransport({ stream: { write() {} }, maxBufferBytes: 0 })).toThrow(
      LoggerConfigurationError,
    );

    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const written: string[] = [];
    const webStream = new WritableStream<string>({
      async write(chunk) {
        await gate;
        written.push(chunk);
      },
    });
    const errors: unknown[] = [];
    const transport = new StreamTransport({
      stream: webStream,
      maxBufferBytes: 20,
      onError: (err) => errors.push(err),
    });
    const entry = {
      timestamp: "2026-12-21T00:00:00.000Z",
      level: "info" as const,
      message: "m",
      context: {},
    };

    const p1 = transport.write("1234567890", entry); // 11 bytes (accepted)
    transport.write("abcdefghij", entry); // 11 bytes (11 + 11 > 20 -> dropped)
    expect(transport.droppedCount).toBe(1);
    expect(errors.length).toBe(1);

    releaseWrite();
    await p1;
    await transport.close();
    expect(written).toEqual(["1234567890\n"]);
  });

  it("MemoryTransport ring buffer preserves FIFO order across multiple wrap-arounds", () => {
    const memory = new MemoryTransport({ maxEntries: 3 });
    const entry = (n: number) => ({
      timestamp: "2026-12-21T00:00:00.000Z",
      level: "info" as const,
      message: `m-${n}`,
      event: `e.${n}`,
      context: {},
    });

    for (let i = 1; i <= 10; i++) {
      memory.write(`line-${i}`, entry(i));
    }
    expect(memory.size).toBe(3);
    expect(memory.lines).toEqual(["line-8", "line-9", "line-10"]);
    expect(memory.entries.map((e) => e.message)).toEqual(["m-8", "m-9", "m-10"]);
    // 连续读取 records 复用缓存快照
    expect(memory.records).toBe(memory.records);
    expect(memory.findByEvent("e.9").length).toBe(1);
    memory.clear();
    expect(memory.size).toBe(0);
    expect(memory.lines).toEqual([]);
  });

  it("httpLogging records actual URL pathname in path, keeps template in route, and skips traceparent when provider supplies traceId", async () => {
    const memory = new MemoryTransport();
    const providerTraceId = "1234567890abcdef1234567890abcdef";
    const providerSpanId = "abcdef1234567890";
    const logger = createStructuredLogger({
      level: "info",
      transports: [memory],
      contextProviders: [() => ({ traceId: providerTraceId, spanId: providerSpanId })],
    });

    let traceHeaderReads = 0;
    const headers = new Headers({
      traceparent: "00-ffffffffffffffffffffffffffffffff-1111111111111111-01",
    });
    const origGet = headers.get.bind(headers);
    headers.get = (name: string) => {
      if (name.toLowerCase() === "traceparent") traceHeaderReads++;
      return origGet(name);
    };

    const state = new Map<symbol, unknown>();
    const ctx = {
      req: { url: "http://localhost:3000/orders/42?expand=items#section" },
      method: "GET",
      path: "/orders/:id",
      query: new URLSearchParams("expand=items"),
      headers,
      route: { method: "GET", path: "/orders/:id" },
      state,
      get: <T>(k: StateKey<T>) => state.get(k) as T | undefined,
      set: <T>(k: StateKey<T>, v: T) => state.set(k, v),
      onAbort: () => () => {},
    } as unknown as HttpContext;

    const mw = httpLogging(logger);
    await mw.handle(ctx, async () => new Response("ok", { status: 200 }));

    expect(traceHeaderReads).toBe(0);
    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect(parsed.route).toBe("/orders/:id");
    expect(parsed.path).toBe("/orders/42");
    expect(parsed.traceId).toBe(providerTraceId);
    expect(parsed.spanId).toBe(providerSpanId);
  });

  it("uses copy-on-write sanitization, pre-sanitizes base/child, and skips clean serializeError output", () => {
    const sanitizer = createSanitizer(true);
    const cleanFlat = { orderId: "o1", count: 3, nested: { ok: true }, tags: ["a", "b"] };
    expect(sanitizer.sanitizeRecord(cleanFlat)).toBe(cleanFlat);
    expect(sanitizer.isCleanSerializedError(serializeError(new Error("plain boom")))).toBe(true);
    expect(
      sanitizer.isCleanSerializedError(
        serializeError(Object.assign(new Error("secret"), { details: { apiKey: "k" } })),
      ),
    ).toBe(false);

    const memory = new MemoryTransport();
    const baseMeta = { nested: { password: "initial-secret", ok: true } };
    const logger = createStructuredLogger({
      level: "info",
      base: baseMeta,
      transports: [memory],
    });
    // 创建后修改原始 base 对象不应绕过预脱敏
    baseMeta.nested.password = "mutated-secret";
    const child = logger.child({ accessToken: "tok-123", region: "cn" });
    child.info("hello", { event: "test.presanitized", safe: 1 });

    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect((parsed.nested as Record<string, unknown>).password).toBe("[REDACTED]");
    expect((parsed.nested as Record<string, unknown>).ok).toBe(true);
    expect(parsed.accessToken).toBe("[REDACTED]");
    expect(parsed.region).toBe("cn");
  });
});
