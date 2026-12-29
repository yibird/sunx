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
  ConsoleTransport,
  createSanitizer,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  LoggerConfigurationError,
  LoggerModule,
  MemoryTransport,
  parseTraceparent,
  prettyFormat,
  runWithLogContext,
  safeJsonStringify,
  serializeError,
  StreamTransport,
  STRUCTURED_LOGGER,
} from "../index.ts";
import { getRequestLogger, getRequestTrace, httpLogging } from "../src/http/index.ts";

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
      flushInterval: 0,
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
      flushInterval: 0,
      mkdir: false,
      onError: (err) => retryErrors.push(err),
    });
    // 指向不存在目录（mkdir: false）触发首次 open 失败
    const badSubPath = join(dir, "missing-dir", "app.log");
    const recoverable = new FileTransport({
      path: badSubPath,
      highWaterMark: 1024,
      maxBufferBytes: 4096,
      flushInterval: 0,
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

  it("maintains exact JSON parity between fused direct-write fast path and MemoryTransport pipeline", () => {
    const fixedTs = "2026-12-21T12:00:00.000Z";
    const capture = (
      mode: "stream" | "console" | "memory",
      opts?: { base?: Record<string, unknown>; mask?: boolean; maxKeys?: number },
    ) => {
      const lines: string[] = [];
      const transport =
        mode === "stream"
          ? new StreamTransport({ stream: { write: (c) => lines.push(String(c).trimEnd()) } })
          : mode === "console"
            ? new ConsoleTransport({
                stdout: { write: (c) => lines.push(c.trimEnd()) },
                stderr: { write: (c) => lines.push(c.trimEnd()) },
              })
            : new MemoryTransport();

      const logger = createStructuredLogger({
        level: "debug",
        timestamp: () => fixedTs,
        base: opts?.base,
        mask: opts?.mask,
        sanitize: opts?.maxKeys ? { maxKeys: opts.maxKeys } : undefined,
        format: jsonFormat(),
        transports: [transport],
      });
      return {
        logger,
        getLines: () => (transport instanceof MemoryTransport ? transport.lines : lines),
      };
    };

    const fixedError = new Error("upstream fail");
    const runScenario = (mode: "stream" | "console" | "memory") => {
      const c = capture(mode, { base: { service: "orders", env: "prod" } });
      const child = c.logger.child({ pkgTag: "billing", region: "cn" });

      // 1. Zero dynamic context
      child.info("heartbeat");
      // 2. Flat context + unicode + control chars + surrogate pair + special numbers
      child.info('pay "ok" \n 中文 🚀', {
        orderId: "ord_1",
        amount: 99,
        negZero: -0,
        nanVal: Number.NaN,
        infVal: Number.POSITIVE_INFINITY,
        ok: true,
        nil: null,
        ignored: undefined,
      });
      // 3. Static key override (must NOT produce duplicate JSON keys)
      child.info("override", { service: "payments", region: "us" });
      // 4. Nested plain object + redaction + skip undefined
      child.info("nested", {
        password: "secret-password",
        meta: { userId: "u_1", retries: 2, apiKey: "k-123", undef: undefined, deep: { a: 1 } },
      });
      // 5. Reserved fields & collisions
      child.warn("reserved", { event: "order.warn", package: "orders" });
      child.warn("collision", {
        timestamp: "fake",
        level: "debug",
        message: "fake-msg",
        event: 123 as unknown as string,
      });
      // 6. Error serialization via fused fast path
      child.error("boom", fixedError, { requestId: "req_42" });
      // 7. ALS trace + disjoint & overlapping callContext
      runWithLogContext(
        {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          tenantId: "t_1",
        },
        () => {
          child.info("als-disjoint", { orderId: "ord_2" });
          child.info("als-overlap", { tenantId: "t_2", service: "override-svc" });
          child.info("als-collision", { traceId: "other-trace" });
        },
      );
      // 8. Prototype pollution safety
      child.info(
        "proto",
        JSON.parse('{"__proto__":{"polluted":true},"nested":{"__proto__":{"bad":1},"ok":1}}'),
      );
      // 9. Standalone maxKeys overflow
      const small = capture(mode, { maxKeys: 2 });
      small.logger.info("overflow", { a: 1, b: 2, c: 3 });

      const allLines = [...c.getLines(), ...small.getLines()];
      // Verify every single emitted line is valid JSON with zero duplicate top-level keys on override
      const overrideLine = c.getLines()[2]!;
      expect((overrideLine.match(/"service":/g) ?? []).length).toBe(1);
      expect((overrideLine.match(/"region":/g) ?? []).length).toBe(1);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).bad).toBeUndefined();
      return allLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    };

    const memParsed = runScenario("memory");
    const streamParsed = runScenario("stream");
    const consoleParsed = runScenario("console");

    expect(streamParsed).toEqual(memParsed);
    expect(consoleParsed).toEqual(memParsed);
  });

  it("FileTransport slab buffer handles high-volume multi-byte UTF-8, oversized lines, and backpressure recovery", async () => {
    const dir = await makeTempDir();
    const logPath = join(dir, "slab.log");
    const transport = new FileTransport({
      path: logPath,
      highWaterMark: 4096,
      maxBufferBytes: 1024 * 1024,
      flushInterval: 0,
    });
    const entry = {
      timestamp: "2026-12-21T00:00:00.000Z",
      level: "info" as const,
      message: "slab",
      context: {},
    };

    const totalLines = 10_000;
    for (let i = 0; i < totalLines; i++) {
      if (i === 500) {
        // Line larger than highWaterMark (4096) & containing multi-byte UTF-8
        transport.write(`BIG-${"中".repeat(2000)}-${i}`, entry);
      } else {
        transport.write(`line-${i}-你好-🚀`, entry);
      }
    }
    await transport.close();

    const text = await readFile(logPath, "utf8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(totalLines);
    expect(lines[0]).toBe("line-0-你好-🚀");
    expect(lines[500]).toBe(`BIG-${"中".repeat(2000)}-500`);
    expect(lines[totalLines - 1]).toBe(`line-${totalLines - 1}-你好-🚀`);
  });

  it("handles re-entrant logging inside a getter without false [Circular] markers and invalidates cached level gate", () => {
    const lines: string[] = [];
    const logger = createStructuredLogger({
      level: "info",
      transports: [
        new StreamTransport({ stream: { write: (c) => lines.push(String(c).trimEnd()) } }),
      ],
    });

    const shared = { tag: "reentrant" };
    let reentered = false;
    const tricky = {
      get inner() {
        if (!reentered) {
          reentered = true;
          logger.info("inside getter", { shared });
        }
        return shared;
      },
    };
    logger.info("outer", { tricky });
    expect(lines.length).toBe(2);
    const innerParsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    const outerParsed = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(innerParsed.shared).toEqual({ tag: "reentrant" });
    expect((outerParsed.tricky as Record<string, unknown>).inner).toEqual({ tag: "reentrant" });

    // Dynamic setLevel / setPackageLevel / close invalidation
    logger.debug("hidden");
    expect(lines.length).toBe(2);
    logger.setPackageLevel("queue", "debug");
    logger.debug("queue visible", { package: "queue" });
    expect(lines.length).toBe(3);
    logger.setLevel("error");
    logger.info("now hidden");
    expect(lines.length).toBe(3);
    logger.setPackageLevel("queue", undefined);
    logger.debug("queue hidden again", { package: "queue" });
    expect(lines.length).toBe(3);
    logger.close();
    logger.error("closed hidden");
    expect(lines.length).toBe(3);
  });

  it("hot-swaps root and existing child methods across setLevel, setPackageLevel, and close", async () => {
    const lines: string[] = [];
    const logger = createStructuredLogger({
      level: "info",
      transports: [new StreamTransport({ stream: { write: (c) => lines.push(String(c)) } })],
    });
    const child = logger.child({ service: "orders" });
    const initialDebug = logger.debug;
    const initialChildDebug = child.debug;

    // info 模式下 debug 直接绑定为 noop
    logger.debug("drop-1");
    child.debug("drop-2");
    expect(lines.length).toBe(0);

    // 降级到 debug 后 root 与既有 child 即时恢复输出
    logger.setLevel("debug");
    expect(logger.debug).not.toBe(initialDebug);
    expect(child.debug).not.toBe(initialChildDebug);
    logger.debug("root-dbg");
    child.debug("child-dbg");
    expect(lines.length).toBe(2);

    // 开启 packageLevels 后切换为精确包级门控
    logger.setLevel("warn");
    logger.setPackageLevel("queue", "debug");
    logger.debug("drop-no-pkg");
    logger.debug("keep-pkg", { package: "queue" });
    child.debug("keep-child-pkg", { package: "queue" });
    expect(lines.length).toBe(4);

    // 清除包级覆盖后重新切回 noop
    logger.setPackageLevel("queue", undefined);
    expect(logger.debug).toBe(initialDebug);
    expect(child.debug).toBe(initialChildDebug);
    logger.debug("drop-after-clear", { package: "queue" });
    expect(lines.length).toBe(4);

    // close 后全部方法切换为 noop
    await logger.close();
    expect(logger.error).toBe(initialDebug);
    expect(child.error).toBe(initialChildDebug);
    logger.error("drop-closed");
    child.error("drop-child-closed");
    expect(lines.length).toBe(4);
  });

  it("refreshes tick clock cache across await boundaries and handles direct Error JSON parity & nested reserved keys", async () => {
    const streamLines: string[] = [];
    const mem = new MemoryTransport();
    const streamLogger = createStructuredLogger({
      level: "debug",
      format: jsonFormat(),
      transports: [new StreamTransport({ stream: { write: (c) => streamLines.push(String(c)) } })],
    });
    const memLogger = createStructuredLogger({
      level: "debug",
      format: jsonFormat(),
      transports: [mem],
    });

    // 1. Tick 时钟缓存在 await sleep 后自动失效并更新时间戳
    streamLogger.info("t1");
    const ts1 = (JSON.parse(streamLines[0]!) as { timestamp: string }).timestamp;
    await Bun.sleep(15);
    streamLogger.info("t2");
    const ts2 = (JSON.parse(streamLines[1]!) as { timestamp: string }).timestamp;
    expect(ts2 > ts1).toBe(true);

    // 2. 直接 Error JSON 快速路径与回退路径等价性
    streamLines.length = 0;
    mem.clear();

    const plainErr = new Error("plain fail");
    const codedErr = Object.assign(new Error("coded fail"), { code: "E_TIMEOUT" });
    const causeErr = new Error("outer", { cause: new Error("inner") });
    const aggErr = new AggregateError([new Error("a1"), new Error("a2")], "multi");
    const extraErr = Object.assign(new Error("extra"), { retryable: true, status: 503 });
    const getterErr = new Error("getter-err");
    Object.defineProperty(getterErr, "code", {
      enumerable: true,
      get() {
        throw new Error("boom getter");
      },
    });
    const hugeStackErr = new Error("huge-stack");
    hugeStackErr.stack = "X".repeat(20_000);

    for (const err of [plainErr, codedErr, causeErr, aggErr, extraErr, getterErr, hugeStackErr]) {
      streamLogger.error("err-case", err);
      memLogger.error("err-case", err);
    }

    // 3. 嵌套对象包含顶层保留字段名（message/level/error）且同时包含敏感字段
    const nestedReserved = {
      meta: { message: "nested-msg", level: "high", password: "sec", error: "not-top-error" },
    };
    streamLogger.info("nested-reserved", nestedReserved);
    memLogger.info("nested-reserved", nestedReserved);

    expect(streamLines.length).toBe(mem.lines.length);
    for (let i = 0; i < mem.lines.length; i++) {
      const sObj = JSON.parse(streamLines[i]!) as Record<string, unknown>;
      const mObj = JSON.parse(mem.lines[i]!) as Record<string, unknown>;
      delete sObj.timestamp;
      delete mObj.timestamp;
      expect(sObj).toEqual(mObj);
    }
    const nestedOut = JSON.parse(streamLines.at(-1)!) as {
      message: string;
      level: string;
      meta: Record<string, unknown>;
    };
    expect(nestedOut.message).toBe("nested-reserved");
    expect(nestedOut.level).toBe("info");
    expect(nestedOut.meta).toEqual({
      message: "nested-msg",
      level: "high",
      password: "[REDACTED]",
      error: "not-top-error",
    });
  });

  it("logger.template() matches standard logger JSON & LogEntry parity across transports and edge cases", async () => {
    const fixedTs = () => "2026-12-21T12:00:00.000Z";
    const fixedError = Object.assign(new Error("tpl boom"), { code: "E_TPL" });
    const causeError = new Error("tpl outer", { cause: new Error("tpl inner") });
    const circ: Record<string, unknown> = { ok: true };
    circ.self = circ;

    const runParity = (mode: "stream" | "console" | "memory" | "pretty") => {
      const lines: string[] = [];
      const mem = mode === "memory" ? new MemoryTransport() : undefined;
      const transport =
        mode === "stream"
          ? new StreamTransport({ stream: { write: (c) => lines.push(String(c).trimEnd()) } })
          : mode === "console"
            ? new ConsoleTransport({
                stdout: { write: (c) => lines.push(String(c).trimEnd()) },
                stderr: { write: (c) => lines.push(String(c).trimEnd()) },
              })
            : mode === "pretty"
              ? new StreamTransport({
                  stream: { write: (c) => lines.push(String(c).trimEnd()) },
                })
              : mem!;

      const logger = createStructuredLogger({
        level: "debug",
        timestamp: fixedTs,
        format: mode === "pretty" ? prettyFormat({ colors: false }) : jsonFormat(),
        transports: [transport],
      });

      const getLines = () => (mem ? mem.lines : lines);
      const reset = () => {
        if (mem) mem.clear();
        else lines.length = 0;
      };

      const child = logger.child({ service: "orders", env: "prod" });

      // 1. Fixed message arities 0, 1, 3, 5, 8
      const f0 = child.template("info", "fixed-0", [] as const);
      const f1 = child.template("info", "fixed-1", ["orderId"] as const);
      const f3 = child.template("info", "fixed-3", ["orderId", "amount", "ok"] as const, {
        event: "order.paid",
        component: "billing",
      });
      const f5 = child.template("warn", "fixed-5", ["a", "b", "c", "d", "e"] as const);
      const f8 = child.template("info", "fixed-8", [
        "k1",
        "k2",
        "k3",
        "k4",
        "k5",
        "k6",
        "k7",
        "k8",
      ] as const);

      // 2. Dynamic message arities 0, 3, 5, 8 + error slot
      const d0 = child.template("debug", [] as const);
      const d3 = child.template("info", ["orderId", "password", "meta"] as const);
      const d5 = child.template("warn", ["a", "b", "c", "d", "e"] as const);
      const d8 = child.template("error", [
        "k1",
        "k2",
        "k3",
        "k4",
        "k5",
        "k6",
        "k7",
        "error",
      ] as const);

      // 3. Emit via templates
      const emitAll = (useTemplate: boolean) => {
        if (useTemplate) {
          f0();
          f1("ord_1");
          f3("ord_3", 99.5, true);
          f3("ord_skip", undefined, false);
          f5("v1", undefined, 3, null, false);
          f8(1, 2, 3, 4, 5, 6, 7, 8);
          d0("dyn-0");
          d3("dyn-3", "ord_9", "top-secret", { userId: "u_1", password: "nested-secret" });
          d5("dyn-5", 'escape "quote"\nline', Number.NaN, Number.POSITIVE_INFINITY, 123n, circ);
          d8("err-8", 1, 2, 3, 4, 5, 6, 7, fixedError);
          d8("err-cause", 1, 2, 3, 4, 5, 6, 7, causeError);
          runWithLogContext(
            {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              requestId: "req_als",
              tenantId: "t_als",
            },
            () => {
              f3("ord_als", 10, true);
              const overlap = child.template("info", "als-overlap", [
                "tenantId",
                "service",
              ] as const);
              overlap("t_override", "svc_override");
              const collide = child.template("info", "als-collision", ["traceId"] as const);
              collide("other-trace");
            },
          );
          const reserved = child.template("info", "reserved-tpl", [
            "timestamp",
            "level",
            "message",
            "event",
            "package",
          ] as const);
          reserved("fake-ts", "fatal", "fake-msg", "custom.evt", "custom.pkg");
          const dup = child.template("info", "dup-tpl", ["x", "x"] as const);
          dup(1, 2);
          const proto = child.template("info", "proto-tpl", ["__proto__", "safe"] as const);
          proto({ polluted: true }, "yes");
        } else {
          child.info("fixed-0");
          child.info("fixed-1", { orderId: "ord_1" });
          child.info("fixed-3", {
            event: "order.paid",
            component: "billing",
            orderId: "ord_3",
            amount: 99.5,
            ok: true,
          });
          child.info("fixed-3", {
            event: "order.paid",
            component: "billing",
            orderId: "ord_skip",
            ok: false,
          });
          child.warn("fixed-5", { a: "v1", c: 3, d: null, e: false });
          child.info("fixed-8", { k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, k6: 6, k7: 7, k8: 8 });
          child.debug("dyn-0");
          child.info("dyn-3", {
            orderId: "ord_9",
            password: "top-secret",
            meta: { userId: "u_1", password: "nested-secret" },
          });
          child.warn("dyn-5", {
            a: 'escape "quote"\nline',
            b: Number.NaN,
            c: Number.POSITIVE_INFINITY,
            d: 123n,
            e: circ,
          });
          child.error("err-8", fixedError, { k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, k6: 6, k7: 7 });
          child.error("err-cause", causeError, { k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, k6: 6, k7: 7 });
          runWithLogContext(
            {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              requestId: "req_als",
              tenantId: "t_als",
            },
            () => {
              child.info("fixed-3", {
                event: "order.paid",
                component: "billing",
                orderId: "ord_als",
                amount: 10,
                ok: true,
              });
              child.info("als-overlap", { tenantId: "t_override", service: "svc_override" });
              child.info("als-collision", { traceId: "other-trace" });
            },
          );
          child.info("reserved-tpl", {
            timestamp: "fake-ts",
            level: "fatal",
            message: "fake-msg",
            event: "custom.evt",
            package: "custom.pkg",
          });
          child.info("dup-tpl", { x: 2 });
          const protoCtx: Record<string, unknown> = {};
          Object.defineProperty(protoCtx, "__proto__", {
            value: { polluted: true },
            enumerable: true,
            configurable: true,
            writable: true,
          });
          protoCtx.safe = "yes";
          child.info("proto-tpl", protoCtx);
        }
      };

      emitAll(true);
      const tplOut = [...getLines()];
      reset();
      emitAll(false);
      const stdOut = [...getLines()];

      expect(tplOut.length).toBe(stdOut.length);
      if (mode === "pretty") {
        expect(tplOut).toEqual(stdOut);
      } else {
        for (let i = 0; i < stdOut.length; i++) {
          expect(JSON.parse(tplOut[i]!)).toEqual(JSON.parse(stdOut[i]!));
        }
        if (mem) {
          // Verify MemoryTransport entries also match
          expect(tplOut.every((l) => l.length > 0)).toBe(true);
        }
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    };

    runParity("stream");
    runParity("console");
    runParity("memory");
    runParity("pretty");

    // Verify maxStringLength truncation & maxKeys overflow & FileTransport
    const dir = await makeTempDir();
    const filePath = join(dir, "tpl.log");
    const fileLogger = createStructuredLogger({
      level: "info",
      timestamp: fixedTs,
      sanitize: { maxKeys: 2, maxStringLength: 8 },
      transports: [new FileTransport({ path: filePath, flushInterval: 0 })],
    });
    const tplTrunc = fileLogger.template("info", "trunc", ["s", "b", "c"] as const);
    tplTrunc("1234567890", 2, 3);
    await fileLogger.close();
    const fileObj = JSON.parse((await readFile(filePath, "utf8")).trim()) as Record<
      string,
      unknown
    >;
    expect(fileObj.s).toBe("12345678...[truncated]");
    expect(fileObj.b).toBe(2);
    expect(fileObj.c).toBeUndefined();
    expect(fileObj["...truncatedKeys"]).toBe(1);

    // Verify filters, serializers, contextProviders, and custom censor/paths mask
    const specialLines: string[] = [];
    const specialLogger = createStructuredLogger({
      level: "debug",
      timestamp: fixedTs,
      contextProviders: [() => ({ traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })],
      filters: [(e) => (e.message === "drop-me" ? undefined : e)],
      serializers: { user: (u) => ({ id: (u as { id: string }).id }) },
      mask: {
        paths: ["headers.x-api-key"],
        censor: (_v, _p, k) => `<${k}>`,
      },
      transports: [
        new StreamTransport({ stream: { write: (c) => specialLines.push(String(c).trimEnd()) } }),
      ],
    });
    const tplSpecial = specialLogger.template("info", ["user", "headers", "password"] as const);
    tplSpecial("drop-me", { id: "u1", extra: "x" }, { "x-api-key": "k1" }, "pw");
    tplSpecial("keep-me", { id: "u1", extra: "x" }, { "x-api-key": "k1" }, "pw");
    expect(specialLines.length).toBe(1);
    const specialObj = JSON.parse(specialLines[0]!) as Record<string, unknown>;
    expect(specialObj.traceId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(specialObj.user).toEqual({ id: "u1" });
    expect(specialObj.headers).toEqual({ "x-api-key": "<x-api-key>" });
    expect(specialObj.password).toBe("<password>");
  });

  it("logger.template() respects dynamic setLevel, setPackageLevel, close, and config validation", async () => {
    const lines: string[] = [];
    const logger = createStructuredLogger({
      level: "info",
      transports: [new StreamTransport({ stream: { write: (c) => lines.push(String(c)) } })],
    });
    const orders = logger.child({ package: "orders" });
    const tplInfo = logger.template("info", "root-info", ["n"] as const);
    const tplDebug = logger.template("debug", "root-debug", ["n"] as const);
    const tplOrderInfo = orders.template("info", "order-info", ["id"] as const);

    // Initial: info enabled, debug disabled
    tplDebug(1);
    tplInfo(2);
    tplOrderInfo("o1");
    expect(lines.length).toBe(2);

    // setLevel("warn") disables info template
    logger.setLevel("warn");
    tplInfo(3);
    tplOrderInfo("o2");
    expect(lines.length).toBe(2);

    // setPackageLevel("orders", "debug") re-enables orders template only
    logger.setPackageLevel("orders", "debug");
    tplInfo(4);
    tplOrderInfo("o3");
    expect(lines.length).toBe(3);

    // setPackageLevel("orders", "silent") disables orders template
    logger.setPackageLevel("orders", "silent");
    tplOrderInfo("o4");
    expect(lines.length).toBe(3);

    // setLevel("debug") re-enables root debug template
    logger.setLevel("debug");
    tplDebug(5);
    expect(lines.length).toBe(4);

    // close() permanently disables all templates
    await logger.close();
    tplDebug(6);
    tplInfo(7);
    expect(lines.length).toBe(4);

    // Config validation
    expect(() => logger.template("silent" as never, "msg", [] as const)).toThrow(
      LoggerConfigurationError,
    );
    expect(() => logger.template("bad" as never, "msg", [] as const)).toThrow(
      LoggerConfigurationError,
    );
    expect(() => logger.template("info", "msg", "not-array" as never)).toThrow(
      LoggerConfigurationError,
    );
    expect(() => logger.template("info", "msg", [123 as never])).toThrow(LoggerConfigurationError);

    // Defensive snapshot: mutating input fields array after compile must not affect template
    const mem = new MemoryTransport();
    const snapLogger = createStructuredLogger({ transports: [mem] });
    const fields = ["a", "b"];
    const tplSnap = snapLogger.template("info", "snap", fields);
    fields[0] = "mutated";
    tplSnap(1, 2);
    expect(JSON.parse(mem.lines[0]!)).toMatchObject({ a: 1, b: 2 });
  });

  it("logger.template() supports typed [key, type] field specs, error slots (<= 5), masking, and mismatch safety", async () => {
    const fixedTs = () => "2026-12-21T12:00:00.000Z";
    const err = Object.assign(new Error("short-err"), { code: "E_SHORT" });

    const runTyped = (mode: "stream" | "console" | "memory" | "pretty") => {
      const lines: string[] = [];
      const mem = mode === "memory" ? new MemoryTransport() : undefined;
      const transport =
        mode === "stream"
          ? new StreamTransport({ stream: { write: (c) => lines.push(String(c).trimEnd()) } })
          : mode === "console"
            ? new ConsoleTransport({
                stdout: { write: (c) => lines.push(String(c).trimEnd()) },
                stderr: { write: (c) => lines.push(String(c).trimEnd()) },
              })
            : mode === "pretty"
              ? new StreamTransport({ stream: { write: (c) => lines.push(String(c).trimEnd()) } })
              : mem!;
      const logger = createStructuredLogger({
        level: "debug",
        timestamp: fixedTs,
        sanitize: { maxStringLength: 10 },
        format: mode === "pretty" ? prettyFormat({ colors: false }) : jsonFormat(),
        transports: [transport],
      });

      const tplTyped = logger.template(
        "info",
        "typed-order",
        [
          ["orderId", "string"],
          ["amount", "number"],
          ["ok", "boolean"],
          ["password", "string"],
          ["extra", "unknown"],
        ] as const,
        { event: "order.typed" },
      );
      const tplErrFirst = logger.template("error", ["error", ["requestId", "string"]] as const);
      const tplErrSecond = logger.template("error", "err-fixed", [
        ["code", "number"],
        "error",
      ] as const);
      const tplDyn0 = logger.template("info", [] as const);
      const tplDyn2 = logger.template("info", [
        ["a", "string"],
        ["b", "number"],
      ] as const);

      tplTyped("ord_1", 99.5, true, "super-secret", { k: 1 });
      // Runtime type-mismatch safety
      (tplTyped as (...args: unknown[]) => void)(
        "too-long-string-12345",
        Number.NaN,
        "not-bool",
        "still-secret",
        null,
      );
      (tplTyped as (...args: unknown[]) => void)(
        'esc"quote\n',
        Number.POSITIVE_INFINITY,
        false,
        undefined,
        undefined,
      );
      tplErrFirst("req-failed", err, "req_42");
      tplErrSecond(503, err);
      tplDyn0("simple-dyn");
      tplDyn0('quoted"dyn');
      tplDyn2("dyn-2", "v1", 7);

      const out = mem ? [...mem.lines] : [...lines];
      if (mem) {
        const entryErr1 = mem.entries[3]!;
        expect(entryErr1.error).toBeDefined();
        expect("error" in entryErr1.context).toBe(false);
        expect(entryErr1.requestId).toBe("req_42");
        expect(entryErr1.context).toEqual({});

        const entryErr2 = mem.entries[4]!;
        expect(entryErr2.error).toBeDefined();
        expect("error" in entryErr2.context).toBe(false);
        expect(entryErr2.context).toEqual({ code: 503 });
      }
      return out;
    };

    const streamOut = runTyped("stream");
    const consoleOut = runTyped("console");
    const memOut = runTyped("memory");
    const prettyOut = runTyped("pretty");

    expect(streamOut.length).toBe(8);
    expect(consoleOut.length).toBe(8);
    expect(memOut.length).toBe(8);
    expect(prettyOut.length).toBe(8);

    for (let i = 0; i < streamOut.length; i++) {
      const sObj = JSON.parse(streamOut[i]!);
      expect(JSON.parse(consoleOut[i]!)).toEqual(sObj);
      expect(JSON.parse(memOut[i]!)).toEqual(sObj);
    }

    const first = JSON.parse(streamOut[0]!) as Record<string, unknown>;
    expect(first).toEqual({
      timestamp: fixedTs(),
      level: "info",
      message: "typed-order",
      event: "order.typed",
      orderId: "ord_1",
      amount: 99.5,
      ok: true,
      password: "[REDACTED]",
      extra: { k: 1 },
    });

    const mismatch = JSON.parse(streamOut[1]!) as Record<string, unknown>;
    expect(mismatch.orderId).toBe("too-long-s...[truncated]");
    expect(mismatch.amount).toBe("NaN");
    expect(mismatch.ok).toBe("not-bool");
    expect(mismatch.password).toBe("[REDACTED]");
    expect(mismatch.extra).toBeNull();

    // Invalid typed field spec validation
    const valLogger = createStructuredLogger({ transports: [] });
    expect(() => valLogger.template("info", "bad", [["a", "invalid"]] as never)).toThrow(
      LoggerConfigurationError,
    );
    expect(() => valLogger.template("info", "bad", [[123, "string"]] as never)).toThrow(
      LoggerConfigurationError,
    );
    expect(() => valLogger.template("info", "bad", [["a", "string", "extra"]] as never)).toThrow(
      LoggerConfigurationError,
    );
  });

  it("logger.template() keeps header slots (event/traceId/spanId/requestId) on fast path with exact collision & ALS parity", () => {
    const fixedTs = () => "2026-12-21T12:00:00.000Z";
    const err = Object.assign(new Error("hdr-err"), { code: "E_HDR" });

    const runCase = (mode: "stream" | "console" | "memory") => {
      const lines: string[] = [];
      const mem = mode === "memory" ? new MemoryTransport() : undefined;
      const transport =
        mode === "stream"
          ? new StreamTransport({ stream: { write: (c) => lines.push(String(c).trimEnd()) } })
          : mode === "console"
            ? new ConsoleTransport({
                stdout: { write: (c) => lines.push(String(c).trimEnd()) },
                stderr: { write: (c) => lines.push(String(c).trimEnd()) },
              })
            : mem!;
      const logger = createStructuredLogger({
        level: "debug",
        timestamp: fixedTs,
        transports: [transport],
      });
      const childWithEvent = logger.child({ event: "static.event", service: "orders" });

      const tplErrReq = logger.template("error", ["error", ["requestId", "string"]] as const);
      const tplHeaders = logger.template("info", [
        ["requestId", "string"],
        ["orderId", "string"],
        ["event", "string"],
        ["traceId", "string"],
        ["spanId", "string"],
      ] as const);
      const tplAlsMix = logger.template("info", [
        ["event", "string"],
        ["orderId", "string"],
      ] as const);
      const tplOverlapStatic = childWithEvent.template("info", [
        ["event", "string"],
        ["orderId", "string"],
      ] as const);

      const emit = (useTpl: boolean) => {
        if (useTpl) {
          tplErrReq("request failed", err, "req_1");
          tplHeaders("canon", "req_h", "ord_h", "evt.h", "tr_h", "sp_h");
          // Invalid header values must cleanly fall back to ctx_*
          (tplHeaders as (...args: unknown[]) => void)(
            "bad-hdr",
            "",
            "ord_bad",
            42,
            "tr_ok",
            undefined,
          );
          runWithLogContext({ traceId: "als_tr", spanId: "als_sp", requestId: "als_req" }, () => {
            // Disjoint header slot + ALS
            tplAlsMix("als-disjoint", "als.evt", "ord_als");
            // Overlapping header slot + ALS (authoritative ALS must win!)
            tplHeaders("als-overlap", "tpl_req", "ord_ov", "evt.ov", undefined, undefined);
          });
          tplOverlapStatic("static-overlap", "dyn.event", "ord_st");
        } else {
          logger.error("request failed", err, { requestId: "req_1" });
          logger.info("canon", {
            event: "evt.h",
            traceId: "tr_h",
            spanId: "sp_h",
            requestId: "req_h",
            orderId: "ord_h",
          });
          logger.info("bad-hdr", {
            requestId: "",
            orderId: "ord_bad",
            event: 42,
            traceId: "tr_ok",
          });
          runWithLogContext({ traceId: "als_tr", spanId: "als_sp", requestId: "als_req" }, () => {
            logger.info("als-disjoint", { event: "als.evt", orderId: "ord_als" });
            logger.info("als-overlap", {
              requestId: "tpl_req",
              orderId: "ord_ov",
              event: "evt.ov",
            });
          });
          childWithEvent.info("static-overlap", { event: "dyn.event", orderId: "ord_st" });
        }
      };

      emit(true);
      const tplLines = mem ? [...mem.lines] : [...lines];
      const tplEntries = mem ? [...mem.entries] : undefined;
      if (mem) mem.clear();
      else lines.length = 0;
      emit(false);
      const stdLines = mem ? [...mem.lines] : [...lines];

      expect(tplLines.length).toBe(stdLines.length);
      for (let i = 0; i < stdLines.length; i++) {
        expect(JSON.parse(tplLines[i]!)).toEqual(JSON.parse(stdLines[i]!));
      }
      // Canonical key ordering on line 1 (event before traceId before spanId before requestId before orderId)
      const canonLine = tplLines[1]!;
      expect(canonLine.indexOf('"event"')).toBeLessThan(canonLine.indexOf('"traceId"'));
      expect(canonLine.indexOf('"traceId"')).toBeLessThan(canonLine.indexOf('"spanId"'));
      expect(canonLine.indexOf('"spanId"')).toBeLessThan(canonLine.indexOf('"requestId"'));
      expect(canonLine.indexOf('"requestId"')).toBeLessThan(canonLine.indexOf('"orderId"'));
      // Authoritative ALS wins on line 4
      const overlapObj = JSON.parse(tplLines[4]!) as Record<string, unknown>;
      expect(overlapObj.requestId).toBe("als_req");
      expect(overlapObj.ctx_requestId).toBe("tpl_req");
      // MemoryTransport entry check for tplErrReq
      if (tplEntries) {
        expect(tplEntries[0]!.requestId).toBe("req_1");
        expect(tplEntries[0]!.error).toBeDefined();
        expect(tplEntries[0]!.context).toEqual({});
      }
    };

    runCase("stream");
    runCase("console");
    runCase("memory");
  });

  it("H04: incrementally cleans up dead WeakRefs for ephemeral child() and template() while keeping live instances rebindable", async () => {
    const mem = new MemoryTransport();
    const root = createStructuredLogger({
      level: "info",
      base: { service: "h04-test" },
      transports: [mem],
    });

    // Keep one live child and one live template strongly referenced across GC cycles.
    const liveChild = root.child({ component: "live" });
    const livePkgChild = root.child({ package: "http" });
    const liveTemplate = root.template("info", ["step"]);

    // Baseline after warming up logger and GC.
    Bun.gc(true);
    await Bun.sleep(10);
    Bun.gc(true);
    const baselineHeap = process.memoryUsage().heapUsed;

    // Create 30,000 ephemeral children and 10,000 ephemeral templates without ever calling setLevel().
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 1_500; i++) {
        root.child({ reqId: `r-${round}-${i}` });
      }
      for (let i = 0; i < 500; i++) {
        root.template("info", ["k"]);
      }
      if (round % 4 === 3) {
        Bun.gc(true);
        await Bun.sleep(5);
      }
    }

    Bun.gc(true);
    await Bun.sleep(20);
    Bun.gc(true);
    // One more registration burst to ensure incremental pruning runs even if FinalizationRegistry is delayed.
    for (let i = 0; i < 128; i++) {
      root.child({ reqId: `tail-${i}` });
    }
    Bun.gc(true);
    await Bun.sleep(20);
    Bun.gc(true);

    const afterHeap = process.memoryUsage().heapUsed;
    const retainedBytes = afterHeap - baselineHeap;
    // Before H04 fix, 40k dead WeakRefs in state.instances retain >3.5 MB permanently until setLevel().
    expect(retainedBytes).toBeLessThan(1_800_000);

    // Live child, package child, and template MUST still respond to setLevel / setPackageLevel / close.
    mem.clear();
    liveChild.debug("hidden-before");
    livePkgChild.debug("pkg-hidden-before");
    liveTemplate("before", "1");
    expect(mem.entries.length).toBe(1);

    root.setLevel("debug");
    liveChild.debug("visible-after-debug");
    expect(mem.entries.some((e) => e.message === "visible-after-debug")).toBe(true);

    root.setPackageLevel("http", "error");
    livePkgChild.info("pkg-suppressed");
    livePkgChild.error("pkg-visible");
    expect(mem.entries.some((e) => e.message === "pkg-suppressed")).toBe(false);
    expect(mem.entries.some((e) => e.message === "pkg-visible")).toBe(true);

    root.setLevel("error");
    liveTemplate("suppressed-tpl", "2");
    expect(mem.entries.some((e) => e.message === "suppressed-tpl")).toBe(false);

    await root.close();
    const countAfterClose = mem.entries.length;
    liveChild.error("after-close");
    livePkgChild.error("after-close-pkg");
    expect(mem.entries.length).toBe(countAfterClose);
  });

  it("H08: FileTransport UTF-8 rope accounts exact UTF-8 bytes for CJK, emoji, ASCII, in-flight, and failed backlog", async () => {
    const dir = await makeTempDir();
    const dummyEntry = {
      level: "info" as const,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: "",
      context: {},
    };

    // 1. Two lines of 200 CJK chars (200 * 3 + 1 = 601 UTF-8 bytes each; 2 lines = 1202 > 1024).
    const cjkPath = join(dir, "cjk.log");
    const cjkDropped: unknown[] = [];
    const cjkTransport = new FileTransport({
      path: cjkPath,
      maxBufferBytes: 1024,
      highWaterMark: 1024,
      flushInterval: 0,
      onError: (err) => cjkDropped.push(err),
    });
    const cjkLine = "汉".repeat(200);
    expect(Buffer.byteLength(`${cjkLine}\n`, "utf8")).toBe(601);
    cjkTransport.write(cjkLine, dummyEntry);
    cjkTransport.write(cjkLine, dummyEntry);
    await cjkTransport.close();
    expect(cjkTransport.droppedCount).toBe(1);
    expect(cjkDropped.length).toBeGreaterThanOrEqual(1);
    const cjkLines = (await readFile(cjkPath, "utf8")).trim().split("\n");
    expect(cjkLines).toEqual([cjkLine]);

    // 1b. Same 2 x 200 CJK lines via StructuredLogger fast direct raw writer ([INTERNAL_SYNC_RAW_WRITER]).
    const syncRawPath = join(dir, "cjk-sync-raw.log");
    const syncRawTransport = new FileTransport({
      path: syncRawPath,
      maxBufferBytes: 1024,
      highWaterMark: 1024,
      flushInterval: 0,
      onError: () => {},
    });
    const syncRawLogger = createStructuredLogger({
      level: "info",
      transports: [syncRawTransport],
      useAsyncContext: false,
      format: (entry) => entry.message,
    });
    syncRawLogger.info(cjkLine);
    syncRawLogger.info(cjkLine);
    await syncRawLogger.close();
    expect(syncRawTransport.droppedCount).toBe(1);
    expect((await readFile(syncRawPath, "utf8")).trim().split("\n")).toEqual([cjkLine]);

    // 2. Emoji lines (150 * 4 + 1 = 601 UTF-8 bytes each, UTF-16 .length = 301).
    const emojiPath = join(dir, "emoji.log");
    const emojiTransport = new FileTransport({
      path: emojiPath,
      maxBufferBytes: 1024,
      highWaterMark: 1024,
      flushInterval: 0,
      onError: () => {},
    });
    const emojiLine = "😀".repeat(150);
    expect(Buffer.byteLength(`${emojiLine}\n`, "utf8")).toBe(601);
    emojiTransport.write(emojiLine, dummyEntry);
    emojiTransport.write(emojiLine, dummyEntry);
    await emojiTransport.close();
    expect(emojiTransport.droppedCount).toBe(1);
    expect((await readFile(emojiPath, "utf8")).trim().split("\n")).toEqual([emojiLine]);

    // 3. Exact ASCII boundary: 2 x 512 bytes = 1024 fits; 3rd byte drops.
    const asciiPath = join(dir, "ascii.log");
    const asciiTransport = new FileTransport({
      path: asciiPath,
      maxBufferBytes: 1024,
      highWaterMark: 1024,
      flushInterval: 0,
      onError: () => {},
    });
    const ascii511 = "a".repeat(511);
    expect(Buffer.byteLength(`${ascii511}\n`, "utf8")).toBe(512);
    asciiTransport.write(ascii511, dummyEntry);
    asciiTransport.write(ascii511, dummyEntry);
    asciiTransport.write("x", dummyEntry);
    await asciiTransport.close();
    expect(asciiTransport.droppedCount).toBe(1);
    expect((await readFile(asciiPath, "utf8")).trim().split("\n")).toEqual([ascii511, ascii511]);

    // 4. In-flight UTF-8 accounting: start flushing 1st 601-byte CJK line, immediately enqueue 2nd 601-byte CJK line.
    const inFlightPath = join(dir, "inflight.log");
    const inFlightTransport = new FileTransport({
      path: inFlightPath,
      maxBufferBytes: 1024,
      highWaterMark: 512, // line 1 (601 bytes) triggers immediate drain so it moves to #inFlightBytes
      flushInterval: 0,
      onError: () => {},
    });
    inFlightTransport.write(cjkLine, dummyEntry); // immediately starts #drainLoop with 601 in-flight bytes
    inFlightTransport.write(cjkLine, dummyEntry); // 601 in-flight + 601 incoming = 1202 > 1024 -> must drop!
    await inFlightTransport.close();
    expect(inFlightTransport.droppedCount).toBe(1);
    expect((await readFile(inFlightPath, "utf8")).trim().split("\n")).toEqual([cjkLine]);

    // 5. Failed backlog (#failedBufs) + subsequent UTF-8 rope writes enforce 1024-byte budget accurately.
    const missingParent = join(dir, "missing-subdir");
    const failedPath = join(missingParent, "backlog.log");
    const failedTransport = new FileTransport({
      path: failedPath,
      mkdir: false,
      maxBufferBytes: 1024,
      highWaterMark: 1024,
      flushInterval: 0,
      onError: () => {},
    });
    failedTransport.write(cjkLine, dummyEntry); // 601 bytes queued
    await expect(failedTransport.flush()).rejects.toThrow(); // fails ENOENT -> 601-byte Buffer preserved in #failedBufs
    failedTransport.write(cjkLine, dummyEntry); // 601 (#failedBufs) + 601 (incoming) = 1202 > 1024 -> dropped!
    expect(failedTransport.droppedCount).toBe(1);
    const smallAscii = "ok-line"; // 8 bytes -> 601 + 8 = 609 <= 1024 -> accepted!
    failedTransport.write(smallAscii, dummyEntry);
    expect(failedTransport.droppedCount).toBe(1);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(missingParent, { recursive: true });
    await failedTransport.close();
    expect((await readFile(failedPath, "utf8")).trim().split("\n")).toEqual([cjkLine, smallAscii]);
  });
});
