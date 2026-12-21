import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Controller,
  Get,
  HttpFactory,
  HttpModule,
  type HttpContext,
  type StateKey,
} from "@sunxjs/http";
import { createApp, defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import {
  buildFlatRecord,
  createSanitizer,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  LoggerConfigurationError,
  LoggerModule,
  MemoryTransport,
  parseTraceparent,
  safeJsonStringify,
  serializeError,
  StreamTransport,
  STRUCTURED_LOGGER,
} from "../index.ts";
import { getRequestLogger, getRequestTrace, httpLogging } from "../src/http.ts";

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

  it("LoggerModule defaults to global=true and replaceAppLogger=true, validates options, and supports opt-out", async () => {
    expect(() => LoggerModule.forRoot({ global: "yes" as never })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => LoggerModule.forRoot({}, { replaceAppLogger: 1 as never })).toThrow(
      LoggerConfigurationError,
    );
    expect(() =>
      LoggerModule.forRootAsync({ useFactory: () => ({}), global: "no" as never }),
    ).toThrow(LoggerConfigurationError);
    expect(() =>
      LoggerModule.forRootAsync({ useFactory: () => ({}), replaceAppLogger: 0 as never }),
    ).toThrow(LoggerConfigurationError);

    const memory = new MemoryTransport();
    const defaultMod = LoggerModule.forRoot({ level: "info", transports: [memory] });
    expect(defaultMod.global).toBe(true);
    expect(defaultMod.exports).toContain(STRUCTURED_LOGGER);
    expect(defaultMod.exports).toContain(LOGGER);

    @Injectable(LOGGER)
    class ChildConsumer {
      constructor(readonly log: Logger) {}
    }
    const ChildMod = defineModule({
      name: "ChildMod",
      providers: [ChildConsumer],
      exports: [ChildConsumer],
    });
    const app = createApp(
      defineModule({
        name: "LoggerGlobalApp",
        imports: [defaultMod, ChildMod],
      }),
    );
    await app.init();
    const structured = app.get(STRUCTURED_LOGGER);
    expect(app.get(LOGGER)).toBe(structured);
    expect(app.logger).toBe(structured);
    expect(app.module(ChildMod).get(ChildConsumer).log).toBe(structured);
    await app.close();

    const optOutMod = LoggerModule.forRoot(
      { level: "info", transports: [memory] },
      { global: false, replaceAppLogger: false },
    );
    expect(optOutMod.global).toBe(false);
    expect(optOutMod.exports).toEqual([STRUCTURED_LOGGER]);

    const asyncOptOutMod = LoggerModule.forRootAsync({
      global: false,
      replaceAppLogger: false,
      useFactory: () => ({ level: "warn", transports: [memory] }),
    });
    expect(asyncOptOutMod.global).toBe(false);
    expect(asyncOptOutMod.exports).toEqual([STRUCTURED_LOGGER]);

    const asyncApp = createApp(
      defineModule({
        name: "LoggerAsyncGlobalApp",
        imports: [
          LoggerModule.forRootAsync({
            useFactory: () => ({ level: "info", transports: [memory] }),
          }),
        ],
      }),
    );
    await asyncApp.init();
    expect(asyncApp.logger).toBe(asyncApp.get(STRUCTURED_LOGGER));
    await asyncApp.close();
  });

  it("httpLogging() zero-logger overload lazily resolves LOGGER from ctx.scope and degrades gracefully", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "info", transports: [memory] });
    const mw = httpLogging();

    const state = new Map<symbol, unknown>();
    const makeCtx = (scope: unknown): HttpContext =>
      ({
        req: { url: "http://localhost:3000/items/1" },
        method: "GET",
        path: "/items/:id",
        query: new URLSearchParams(),
        headers: new Headers(),
        route: { method: "GET", path: "/items/:id" },
        state,
        scope,
        get: <T>(k: StateKey<T>) => state.get(k) as T | undefined,
        set: <T>(k: StateKey<T>, v: T) => state.set(k, v),
        onAbort: () => () => {},
      }) as unknown as HttpContext;

    const okRes = await mw.handle(
      makeCtx({
        resolve: async (token: unknown) => {
          expect(token).toBe(LOGGER);
          return logger;
        },
      }),
      async () => new Response("ok", { status: 200 }),
    );
    expect(okRes.status).toBe(200);
    expect(memory.findByEvent("http.request.completed")).toHaveLength(1);

    // 缺失或异常 scope 时安全放行 next()，不抛错。
    const missingScopeRes = await mw.handle(makeCtx(undefined), async () => new Response("ok"));
    expect(missingScopeRes.status).toBe(200);
    const brokenScopeRes = await mw.handle(
      makeCtx({
        resolve: async () => {
          throw new Error("scope disposed");
        },
      }),
      async () => new Response("ok"),
    );
    expect(brokenScopeRes.status).toBe(200);
  });

  it("direct jsonFormat, zero-split parseTraceparent, and zero-scope httpLogging preserve exact parity", async () => {
    const fmt = jsonFormat();
    const circular: Record<string, unknown> = { tag: "c" };
    circular.self = circular;

    const entries = [
      {
        timestamp: "2026-12-21T00:00:00.000Z",
        level: "info" as const,
        message: 'hello "world" \\ \n 中文',
        event: "order.paid",
        package: "orders",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        requestId: "req-1",
        context: {
          count: 42,
          negZero: -0,
          nanVal: Number.NaN,
          flag: true,
          nil: null,
          unicode: "☀️ sunx",
          big: 9007199254740993n,
          circ: circular,
          ignoredFn: () => {},
          ignoredUndef: undefined,
        },
      },
      {
        timestamp: "2026-12-21T00:00:00.000Z",
        level: "warn" as const,
        message: "late filter collision",
        context: { level: "spoofed", ok: 1 },
      },
      {
        timestamp: "2026-12-21T00:00:00.000Z",
        level: "error" as const,
        message: "with collision",
        context: { userId: "u1" },
        collisions: { message: "user-msg" },
        error: { name: "Error", message: "boom" },
      },
    ];

    for (const entry of entries) {
      expect(JSON.parse(fmt(entry))).toEqual(JSON.parse(safeJsonStringify(buildFlatRecord(entry))));
    }

    expect(parseTraceparent("  00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01  ")).toEqual(
      {
        version: "00",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        traceFlags: "01",
      },
    );
    expect(
      parseTraceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-vendor"),
    ).toEqual({
      version: "01",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    });
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra"),
    ).toBeUndefined();
    expect(
      parseTraceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01extra"),
    ).toBeUndefined();
    expect(
      parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"),
    ).toBeUndefined();

    // Shared zero-arg httpLogging() across two independent HttpFactory apps resolves each app's LOGGER via ModuleRef without touching ctx.scope or ctx.state
    const sharedMw = httpLogging();
    const memA = new MemoryTransport();
    const memB = new MemoryTransport();
    let seenTraceId: string | undefined;
    let seenLoggerDefined = false;

    @Controller("/check")
    class CheckController {
      @Get("/")
      run(ctx: HttpContext) {
        seenTraceId = getRequestTrace(ctx)?.traceId;
        seenLoggerDefined = getRequestLogger(ctx) !== undefined;
        return { ok: true };
      }
    }

    const appA = await HttpFactory.create(
      defineModule({
        imports: [
          LoggerModule.forRoot({ level: "info", transports: [memA] }),
          HttpModule.forRoot({ controllers: [CheckController], middleware: [sharedMw] }),
        ],
        providers: [CheckController],
      }),
      { autoBootstrap: true },
    );
    const appB = await HttpFactory.create(
      defineModule({
        imports: [
          LoggerModule.forRoot({ level: "info", transports: [memB] }),
          HttpModule.forRoot({ controllers: [CheckController], middleware: [sharedMw] }),
        ],
        providers: [CheckController],
      }),
      { autoBootstrap: true },
    );
    try {
      const resA = await appA.inject("/check");
      expect(resA.status).toBe(200);
      expect(seenTraceId).toHaveLength(32);
      expect(seenLoggerDefined).toBe(true);
      expect(memA.findByEvent("http.request.completed")).toHaveLength(1);
      expect(memB.findByEvent("http.request.completed")).toHaveLength(0);

      const resB = await appB.inject("/check");
      expect(resB.status).toBe(200);
      expect(memB.findByEvent("http.request.completed")).toHaveLength(1);
    } finally {
      await appA.close();
      await appB.close();
    }
  });
});
