import { describe, expect, it } from "bun:test";
import {
  Config,
  createApp,
  createToken,
  defineModule,
  Injectable,
  LOGGER,
  packageLogger,
  type Logger,
} from "@sunxjs/core";
import {
  createSanitizer,
  createStructuredLogger,
  getLogContext,
  isStructuredLogger,
  jsonFormat,
  LoggerConfigurationError,
  LoggerModule,
  LoggerTransportError,
  MemoryTransport,
  prettyFormat,
  runWithLogContext,
  safeJsonStringify,
  serializeError,
  serializeRequest,
  serializeResponse,
  STRUCTURED_LOGGER,
  updateLogContext,
  type LogEntry,
  type LogTransport,
} from "../index.ts";
import { createTestLogger } from "../src/testing/contracts.ts";

describe("StructuredLogger core pipeline", () => {
  it("integrates directly with @sunxjs/core createApp, packageLogger and LoggerModule", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({
      level: "debug",
      base: { service: "billing" },
      transports: [memory],
    });
    expect(isStructuredLogger(logger)).toBe(true);
    expect(isStructuredLogger({})).toBe(false);

    @Injectable(LOGGER)
    class InvoiceService {
      readonly #log: Logger;
      constructor(log: Logger) {
        this.#log = packageLogger(log, "billing");
      }
      issue(id: string): void {
        this.#log.info("Invoice issued", { event: "invoice.issued", invoiceId: id });
      }
    }

    const root = defineModule({
      name: "Root",
      imports: [LoggerModule.forRoot(logger)],
      providers: [InvoiceService],
    });

    const app = await createApp(root, { logger });
    await app.init();
    await app.start();

    expect(app.get(STRUCTURED_LOGGER)).toBe(logger);
    app.get(InvoiceService).issue("inv_1");
    await app.close();

    // 默认 LoggerModule 仅在停机时 flush 而不 close，关闭后 logger 仍可输出最终日志。
    expect(logger.closed).toBe(false);
    const issued = memory.findByEvent("invoice.issued");
    expect(issued.length).toBe(1);
    const parsed = JSON.parse(issued[0]!.formatted) as Record<string, unknown>;
    expect(parsed.service).toBe("billing");
    expect(parsed.package).toBe("billing");
    expect(parsed.invoiceId).toBe("inv_1");

    await logger.close();
    expect(logger.closed).toBe(true);
  });

  it("supports LoggerModule.forRoot(options, { closeOnDestroy: true })", async () => {
    const memory = new MemoryTransport();
    const root = defineModule({
      name: "Root",
      imports: [LoggerModule.forRoot({ transports: [memory] }, { closeOnDestroy: true })],
    });
    const app = await createApp(root);
    await app.init();
    const structured = app.get(STRUCTURED_LOGGER);
    structured.info("hello", { event: "test.hello" });
    await app.close();
    expect(structured.closed).toBe(true);
  });

  it("supports dynamic setLevel, packageLevels and fast-path level gating", () => {
    let providerCalls = 0;
    const { logger, memory } = createTestLogger({
      level: "warn",
      packageLevels: { queue: "debug" },
      contextProviders: [
        () => {
          providerCalls++;
          return { dynamic: true };
        },
      ],
    });

    const httpLog = logger.child({ package: "http" });
    const queueLog = logger.child({ package: "queue" });

    // 被级别门控丢弃的日志绝不触发 contextProviders。
    logger.debug("dropped");
    httpLog.info("dropped");
    expect(providerCalls).toBe(0);
    expect(memory.size).toBe(0);

    // packageLevels 覆盖立即生效。
    expect(queueLog.level).toBe("debug");
    expect(httpLog.level).toBe("warn");
    queueLog.debug("queue visible", { event: "queue.debug" });
    expect(memory.size).toBe(1);
    expect(providerCalls).toBe(1);

    // 运行时动态调整全局与包级阈值，对已有 child 立即生效。
    logger.setLevel("info");
    expect(httpLog.level).toBe("info");
    expect(logger.isLevelEnabled("info")).toBe(true);
    expect(logger.isLevelEnabled("debug")).toBe(false);
    httpLog.info("now visible", { event: "http.info" });
    expect(memory.size).toBe(2);

    logger.setPackageLevel("queue", "error");
    expect(queueLog.level).toBe("error");
    queueLog.warn("now dropped");
    expect(memory.size).toBe(2);

    logger.setPackageLevel("queue", undefined);
    expect(queueLog.level).toBe("info");

    logger.setLevel("silent");
    logger.error("silenced");
    expect(memory.size).toBe(2);
  });

  it("validates configuration strictly with LoggerConfigurationError", () => {
    expect(() => createStructuredLogger({ level: "verbose" as never })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => createStructuredLogger({ packageLevels: { "": "info" } })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => createStructuredLogger({ sanitize: { maxDepth: 0 } })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => createStructuredLogger({ mask: { fields: [""] } })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => createStructuredLogger({ mask: { paths: ["   "] } })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => jsonFormat({ collisionStrategy: "invalid" as never })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => jsonFormat({ collisionPrefix: "" })).toThrow(LoggerConfigurationError);

    const { logger } = createTestLogger();
    try {
      logger.setPackageLevel(" ", "debug");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LoggerConfigurationError);
      expect((error as LoggerConfigurationError).name).toBe("LoggerConfigurationError");
    }
  });

  it("produces flat JSON and protects all reserved fields against business context collisions", () => {
    const fixedTime = "2026-12-07T03:00:00.000Z";
    const { logger, memory } = createTestLogger({
      timestamp: () => fixedTime,
      format: jsonFormat({ collisionStrategy: "prefix", collisionPrefix: "ctx_" }),
    });

    runWithLogContext(
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        requestId: "req-authoritative",
      },
      () => {
        logger.error("Payment callback failed", new Error("gateway timeout"), {
          event: "payment.failed",
          package: "payments",
          // 故意注入所有保留字段名及同名前缀键测试冲突保护。
          timestamp: "1999-01-01T00:00:00.000Z",
          level: "debug",
          message: "spoofed message",
          traceId: "spoofed-trace",
          spanId: "spoofed-span",
          requestId: "ext-999",
          error: "spoofed error",
          ctx_message: "already taken",
          amount: 4200,
        });
      },
    );

    expect(memory.size).toBe(1);
    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    const keys = Object.keys(parsed);

    // 保留字段位于固定前缀顺序，且未被任何业务字段篡改。
    expect(keys.slice(0, 8)).toEqual([
      "timestamp",
      "level",
      "message",
      "event",
      "package",
      "traceId",
      "spanId",
      "requestId",
    ]);
    expect(keys.at(-1)).toBe("error");

    expect(parsed.timestamp).toBe(fixedTime);
    expect(parsed.level).toBe("error");
    expect(parsed.message).toBe("Payment callback failed");
    expect(parsed.event).toBe("payment.failed");
    expect(parsed.package).toBe("payments");
    expect(parsed.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(parsed.spanId).toBe("00f067aa0ba902b7");
    expect(parsed.requestId).toBe("req-authoritative");
    expect((parsed.error as Record<string, unknown>).message).toBe("gateway timeout");

    // 业务冲突字段安全保留在 ctx_*（已占用时自动追加 _1），不丢失数据。
    expect(parsed.amount).toBe(4200);
    expect(parsed.ctx_timestamp).toBe("1999-01-01T00:00:00.000Z");
    expect(parsed.ctx_level).toBe("debug");
    expect(parsed.ctx_message).toBe("already taken");
    expect(parsed.ctx_message_1).toBe("spoofed message");
    expect(parsed.ctx_traceId).toBe("spoofed-trace");
    expect(parsed.ctx_spanId).toBe("spoofed-span");
    expect(parsed.ctx_requestId).toBe("ext-999");
    expect(parsed.ctx_error).toBe("spoofed error");
  });

  it("supports collisionStrategy drop, non-string reserved fields, and filter-injected reserved keys", () => {
    const { logger, memory } = createTestLogger({
      format: jsonFormat({ collisionStrategy: "drop" }),
      filters: [
        (entry) => ({
          ...entry,
          context: { ...entry.context, level: "hacked-by-filter", kept: true },
        }),
      ],
    });

    // 无权威 ALS 时，允许字符串 traceId，但非字符串 event/package/traceId 归为冲突并按 drop 丢弃。
    logger.warn("weird context", {
      event: 123 as unknown as string,
      package: "" as string,
      traceId: { bad: true } as unknown as string,
      error: new Error("from context"),
    });

    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe("warn");
    expect(parsed.event).toBeUndefined();
    expect(parsed.package).toBeUndefined();
    expect(parsed.traceId).toBeUndefined();
    expect(parsed.ctx_level).toBeUndefined();
    expect(parsed.kept).toBe(true);
    expect((parsed.error as Record<string, unknown>).message).toBe("from context");
  });

  it("does not duplicate traceId into ctx_traceId when business passes identical value", () => {
    const { logger, memory } = createTestLogger();
    runWithLogContext({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }, () => {
      logger.info("same trace", { traceId: "4bf92f3577b34da6a3ce929d0e0e4736" });
    });
    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect(parsed.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(parsed.ctx_traceId).toBeUndefined();
  });

  it("masks default fields, custom fields, wildcard paths, regex patterns, and custom censors", () => {
    const { logger, memory } = createTestLogger({
      mask: {
        fields: ["phone"],
        paths: ["headers.x-custom-secret", "users.*.idCard", "nested.**.secretVal"],
        patterns: [/bearer/gi],
        censor: (val, path, key) => {
          if (key === "phone" && typeof val === "string") {
            return `${val.slice(0, 3)}****${val.slice(-4)}`;
          }
          if (path === "users.0.idCard") {
            throw new Error("censor crash fallback");
          }
          return "[MASKED]";
        },
      },
    });

    const errWithSecret = Object.assign(new Error("auth failed"), {
      details: { api_key: "sk-live-secret" },
    });

    logger.error("Sensitive payload", errWithSecret, {
      password: "p1",
      API_KEY: "k1",
      tokenCount: 42, // 安全统计字段不得误杀
      phone: "13812345678",
      myBearerToken: "abc",
      headers: {
        authorization: "Bearer xyz",
        "x-custom-secret": "top-secret",
        "x-public": "ok",
      },
      users: [{ idCard: "110101199001011234", name: "Ada" }],
      nested: { a: { b: { secretVal: "deep-secret" } } },
    });

    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect(parsed.password).toBe("[MASKED]");
    expect(parsed.API_KEY).toBe("[MASKED]");
    expect(parsed.tokenCount).toBe(42);
    expect(parsed.phone).toBe("138****5678");
    expect(parsed.myBearerToken).toBe("[MASKED]");
    expect((parsed.headers as Record<string, unknown>).authorization).toBe("[MASKED]");
    expect((parsed.headers as Record<string, unknown>)["x-custom-secret"]).toBe("[MASKED]");
    expect((parsed.headers as Record<string, unknown>)["x-public"]).toBe("ok");
    // censor 抛错时安全回退到默认 replacement。
    expect((parsed.users as Array<Record<string, unknown>>)[0]!.idCard).toBe("[REDACTED]");
    expect((parsed.users as Array<Record<string, unknown>>)[0]!.name).toBe("Ada");
    expect(
      (
        ((parsed.nested as Record<string, unknown>).a as Record<string, unknown>).b as Record<
          string,
          unknown
        >
      ).secretVal,
    ).toBe("[MASKED]");
    // Error 内部详情同样受脱敏保护。
    expect(
      ((parsed.error as Record<string, unknown>).details as Record<string, unknown>).api_key,
    ).toBe("[MASKED]");
  });

  it("handles circular refs vs shared sibling refs, depth/length caps, and non-JSON types safely", () => {
    const { logger, memory } = createTestLogger({
      mask: false,
      sanitize: { maxDepth: 3, maxStringLength: 10, maxArrayLength: 2, maxKeys: 30 },
    });

    const shared = { tag: "shared" };
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;

    const brokenGetterObj = {};
    Object.defineProperty(brokenGetterObj, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });

    logger.info("complex values", {
      first: shared,
      second: shared, // 兄弟共享引用不应误判为 [Circular]
      cyclic,
      deep: { l1: { l2: { l3: { l4: "too deep" } } } },
      longText: "0123456789ABCDEF",
      arr: [1, 2, 3, 4],
      set: new Set(["a", "b", "c"]),
      map: new Map<string, unknown>([
        ["k1", 1],
        ["k2", 2],
      ]),
      big: 9007199254740993n,
      date: new Date("2026-12-07T00:00:00.000Z"),
      badDate: new Date("not-a-date"),
      regex: /sunx/i,
      url: new URL("https://sunx.dev/a"),
      bin: new Uint8Array([1, 2, 3]),
      buf: new ArrayBuffer(8),
      inf: Infinity,
      sym: Symbol("s"),
      fn: function myHandler() {},
      anonFn: () => {},
      nestedErr: new Error("inside context"),
      broken: brokenGetterObj,
    });

    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect(parsed.first).toEqual({ tag: "shared" });
    expect(parsed.second).toEqual({ tag: "shared" });
    expect((parsed.cyclic as Record<string, unknown>).self).toBe("[Circular]");
    expect(
      (
        ((parsed.deep as Record<string, unknown>).l1 as Record<string, unknown>).l2 as Record<
          string,
          unknown
        >
      ).l3,
    ).toBe("[MaxDepth]");
    expect(parsed.longText).toBe("0123456789...[truncated]");
    expect(parsed.arr).toEqual([1, 2, "...(+2 more)"]);
    expect(parsed.set).toEqual(["a", "b", "...(+1 more)"]);
    expect(parsed.map).toEqual({ k1: 1, k2: 2 });
    expect(parsed.big).toBe("9007199254740993");
    expect(parsed.date).toBe("2026-12-07T00:00:00.000Z");
    expect(parsed.badDate).toBe("Invalid Date");
    expect(parsed.regex).toBe("/sunx/i");
    expect(parsed.bin).toBe("[Binary 3 bytes]");
    expect(parsed.buf).toBe("[Binary 8 bytes]");
    expect(parsed.inf).toBe("Infinity");
    expect(parsed.sym).toBe("Symbol(s)");
    expect(parsed.fn).toBe("[Function: myHandler]");
    expect(parsed.anonFn).toBe("[Function: anonFn]");
    expect((parsed.nestedErr as Record<string, unknown>).message).toBe("inside con...[truncated]");
    expect((parsed.broken as Record<string, unknown>).boom).toBe("[Unreadabl...[truncated]");

    // 独立验证 maxKeys 对顶层对象、嵌套对象与 Map 的键数截断，以及 DataView 二进制摘要。
    const smallCap = createTestLogger({
      mask: { includeDefaults: false },
      sanitize: { maxKeys: 2 },
    });
    smallCap.logger.info("max keys", {
      a: 1,
      b: {
        k1: 1,
        k2: 2,
        k3: 3,
        map: new Map([
          ["m1", 1],
          ["m2", 2],
          ["m3", 3],
        ]),
      },
      c: new DataView(new ArrayBuffer(4)),
    });
    const capParsed = JSON.parse(smallCap.memory.lines[0]!) as Record<string, unknown>;
    expect(capParsed["...truncatedKeys"]).toBe(1);
    expect((capParsed.b as Record<string, unknown>)["...truncatedKeys"]).toBe(2);

    const mapCap = createTestLogger({ mask: false, sanitize: { maxKeys: 2 } });
    mapCap.logger.info("map cap", {
      map: new Map([
        ["m1", 1],
        ["m2", 2],
        ["m3", 3],
      ]),
      view: new DataView(new ArrayBuffer(4)),
    });
    const mapParsed = JSON.parse(mapCap.memory.lines[0]!) as Record<string, unknown>;
    expect((mapParsed.map as Record<string, unknown>)["...truncatedKeys"]).toBe(1);
    expect(mapParsed.view).toBe("[Binary 4 bytes]");
  });

  it("serializes Error cause chains, AggregateError, circular Error, Request and Response", () => {
    const inner = new Error("root cause");
    const agg = new AggregateError([inner, "plain item"], "multi fail");
    const outer = new Error("top failure", { cause: agg });
    const serialized = serializeError(outer) as Record<string, unknown>;
    expect(serialized.name).toBe("Error");
    expect(serialized.message).toBe("top failure");
    const causeObj = serialized.cause as Record<string, unknown>;
    expect(causeObj.name).toBe("AggregateError");
    expect(Array.isArray(causeObj.errors)).toBe(true);
    expect(((causeObj.errors as unknown[])[0] as Record<string, unknown>).message).toBe(
      "root cause",
    );

    // 循环 Error cause 防护。
    const loop = new Error("loop") as Error & { cause?: unknown };
    loop.cause = loop;
    const loopOut = serializeError(loop) as Record<string, unknown>;
    expect((loopOut.cause as Record<string, unknown>).message).toBe("[Circular]");

    const { logger, memory } = createTestLogger({
      serializers: { req: serializeRequest, res: serializeResponse },
    });
    const req = new Request("https://api.sunx.dev/orders", {
      method: "POST",
      headers: { authorization: "Bearer secret", "x-client": "web" },
    });
    const res = new Response("ok", {
      status: 201,
      statusText: "Created",
      headers: { "set-cookie": "sid=abc", "content-type": "text/plain" },
    });

    logger.info("http pair", { req, res });
    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect((parsed.req as Record<string, unknown>).method).toBe("POST");
    expect(
      ((parsed.req as Record<string, unknown>).headers as Record<string, unknown>).authorization,
    ).toBe("[REDACTED]");
    expect(
      ((parsed.req as Record<string, unknown>).headers as Record<string, unknown>)["x-client"],
    ).toBe("web");
    expect((parsed.res as Record<string, unknown>).status).toBe(201);
    expect(
      ((parsed.res as Record<string, unknown>).headers as Record<string, unknown>)["set-cookie"],
    ).toBe("[REDACTED]");
  });

  it("renders prettyFormat with and without colors, short/full traceId, and error cause chains", () => {
    const plainFmt = prettyFormat({ colors: false, timestampFormat: "time" });
    const colorFmt = prettyFormat({ colors: true, timestampFormat: "iso", fullTraceId: true });
    const noTimeFmt = prettyFormat({ colors: false, timestampFormat: "none" });

    const entry: LogEntry = {
      timestamp: "2026-12-07T03:04:05.678Z",
      level: "error",
      message: "Database query failed",
      event: "db.query.failed",
      package: "db",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      requestId: "req-1",
      context: { sql: "SELECT * FROM users", rows: 0 },
      error: serializeError(
        Object.assign(new Error("connection reset", { cause: new Error("ECONNRESET") }), {
          code: "DB500",
        }),
      ),
    };

    const plain = plainFmt(entry);
    expect(plain).toContain("03:04:05.678 ERROR [db] [trace:4bf92f35] Database query failed");
    expect(plain).toContain("event=db.query.failed");
    expect(plain).toContain('sql="SELECT * FROM users"');
    expect(plain).toContain("Error [DB500]: connection reset");
    expect(plain).toContain("Caused by:");
    expect(plain).toContain("Error: ECONNRESET");

    const colored = colorFmt(entry);
    expect(colored).toContain("\x1b[");
    expect(colored).toContain("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(colored).toContain("2026-12-07T03:04:05.678Z");

    const noTime = noTimeFmt({
      timestamp: "2026-12-07T03:04:05.678Z",
      level: "info",
      message: "Ping",
      requestId: "req-only-1234567890",
      context: {},
    });
    expect(noTime).toBe("INFO  [req:req-only-123] Ping");

    // 默认选项（自动检测 TTY）+ 原始错误值 + AggregateError.errors 渲染。
    const defaultPretty = prettyFormat();
    const aggPretty = defaultPretty({
      timestamp: "custom-time",
      level: "error",
      message: "Batch failed",
      context: { meta: { a: 1 }, empty: null },
      error: serializeError(new AggregateError([new Error("e1"), "raw"], "batch")),
    });
    expect(aggPretty).toContain("Errors (2):");
    expect(aggPretty).toContain("error: raw");
    expect(aggPretty).toContain('meta={"a":1}');

    const httpTs = new Date("2026-12-24T08:22:05.876Z");
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const expectedGinTime = `${httpTs.getFullYear()}/${pad2(httpTs.getMonth() + 1)}/${pad2(httpTs.getDate())} - ${pad2(httpTs.getHours())}:${pad2(httpTs.getMinutes())}:${pad2(httpTs.getSeconds())}`;
    const httpPretty = plainFmt({
      timestamp: "2026-12-24T08:22:05.876Z",
      level: "warn",
      package: "http",
      traceId: "56b96f8777b34da6a3ce929d0e0e4736",
      requestId: "01a2a724-a334-7276-8241-18f8c8c1b987",
      event: "http.request.completed",
      message: "GET /api/v1/greetings/1 404",
      context: {
        traceFlags: "01",
        method: "GET",
        route: "/api/v1/greetings/:id",
        path: "/api/v1/greetings/1",
        status: 404,
        duration: 0.28,
      },
    });
    expect(httpPretty).toBe(
      `[SUNX] ${expectedGinTime} | 404 |    0.28ms | GET     "/api/v1/greetings/1" [trace:56b96f87]`,
    );

    const primErr = plainFmt({
      timestamp: "2026-12-07T03:04:05.678Z",
      level: "error",
      message: "Primitive err",
      context: {},
      error: "string-err",
    });
    expect(primErr).toContain("error: string-err");
  });

  it("isolates nested AsyncLocalStorage scopes and supports updateLogContext", () => {
    expect(getLogContext()).toBeUndefined();
    expect(updateLogContext({ orphan: true })).toBe(false);

    const { logger, memory } = createTestLogger();

    runWithLogContext({ requestId: "req-1", tenantId: "t-1" }, () => {
      expect(updateLogContext({ userId: "u-1" })).toBe(true);
      logger.info("outer before", { event: "ctx.outer1" });

      runWithLogContext({ tenantId: "t-2" }, () => {
        updateLogContext({ extra: "inner", userId: undefined });
        logger.info("inner", { event: "ctx.inner" });
      });

      // 子作用域的修改绝不能污染外层作用域。
      logger.info("outer after", { event: "ctx.outer2" });
    });

    const outer1 = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    const inner = JSON.parse(memory.lines[1]!) as Record<string, unknown>;
    const outer2 = JSON.parse(memory.lines[2]!) as Record<string, unknown>;

    expect(outer1.userId).toBe("u-1");
    expect(outer1.tenantId).toBe("t-1");
    expect(inner.tenantId).toBe("t-2");
    expect(inner.userId).toBeUndefined();
    expect(inner.extra).toBe("inner");
    expect(outer2.tenantId).toBe("t-1");
    expect(outer2.userId).toBe("u-1");
    expect(outer2.extra).toBeUndefined();
  });

  it("reuses shared formatter across multiple transports and isolates all pipeline/transport faults", async () => {
    let formatCalls = 0;
    const sharedFormat = (entry: LogEntry): string => {
      formatCalls++;
      return JSON.stringify({ level: entry.level, message: entry.message });
    };

    const reported: Array<{ source: string; error: unknown }> = [];
    const okMem1 = new MemoryTransport({ name: "mem1", format: sharedFormat });
    const okMem2 = new MemoryTransport({ name: "mem2", level: "warn", format: sharedFormat });
    const badTransport: LogTransport = {
      name: "bad",
      write() {
        throw new Error("sync write failure");
      },
      async flush() {
        throw new Error("flush failure");
      },
      async close() {
        throw new Error("close failure");
      },
    };
    const asyncBadTransport: LogTransport = {
      name: "async-bad",
      async write() {
        throw new Error("async write failure");
      },
    };

    const logger = createStructuredLogger({
      level: "debug",
      format: sharedFormat,
      contextProviders: [
        () => {
          throw new Error("provider boom");
        },
        () => ({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }),
      ],
      serializers: {
        badField: () => {
          throw new Error("serializer boom");
        },
      },
      filters: [
        () => {
          throw new Error("filter boom");
        },
        (entry) => (entry.message === "drop-me" ? undefined : entry),
      ],
      transports: [okMem1, okMem2, badTransport, asyncBadTransport],
      onError: (error, source) => {
        reported.push({ source, error });
      },
    });

    logger.warn("shared format test", { badField: "x" });
    logger.info("drop-me");
    await Bun.sleep(5);

    // 同一日志在 4 个共享同一 formatter 的 transport 之间仅格式化 1 次！
    expect(formatCalls).toBe(1);
    expect(okMem1.size).toBe(1);
    expect(okMem2.size).toBe(1);
    expect(reported.map((r) => r.source)).toEqual(
      expect.arrayContaining([
        "contextProvider[0]",
        "serializer.badField",
        "filter[0]",
        "transport.bad.write",
        "transport.async-bad.write",
      ]),
    );

    // flush() 与 close() 将底层错误包装为 LoggerTransportError 并确保其余 transport 仍被清理。
    await expect(logger.flush()).rejects.toBeInstanceOf(LoggerTransportError);
    await expect(logger.close()).rejects.toBeInstanceOf(LoggerTransportError);
    expect(logger.closed).toBe(true);
  });

  it("supports AsyncDisposable via Symbol.asyncDispose and safeJsonStringify fallback", async () => {
    const memory = new MemoryTransport();
    {
      await using logger = createStructuredLogger({ transports: [memory] });
      logger.info("inside using");
      expect(logger.closed).toBe(false);
    }
    expect(memory.size).toBe(1);

    const cyclic: Record<string, unknown> = { big: 123n };
    cyclic.self = cyclic;
    expect(JSON.parse(safeJsonStringify(cyclic))).toEqual({ big: "123", self: "[Circular]" });
  });

  it("handles empty transports, throwing timestamp/errorSerializer/format/onError, AggregateError on close, and LoggerModule flush fault isolation", async () => {
    // 空 transports 快速路径。
    const silentLogger = createStructuredLogger({ transports: [] });
    silentLogger.info("noop");
    await silentLogger.flush();
    await silentLogger.close();

    // 多个 transport 同时 flush/close 失败聚合成 AggregateError，且 onError 自身抛错也被隔离。
    const makeFailingTransport = (name: string): LogTransport => ({
      name,
      write() {},
      flush() {
        throw new Error(`${name}-flush`);
      },
      close() {
        throw new Error(`${name}-close`);
      },
    });
    const brokenFormatLogger = createStructuredLogger({
      level: "debug",
      timestamp: () => {
        throw new Error("clock fail");
      },
      serializers: {
        error: () => {
          throw new Error("err ser fail");
        },
      },
      format: () => {
        throw new Error("fmt fail");
      },
      transports: [makeFailingTransport("t1"), makeFailingTransport("t2")],
      onError: () => {
        throw new Error("onError fail");
      },
    });
    brokenFormatLogger.error("still safe", new Error("orig"), { event: "e.safe" });

    await expect(brokenFormatLogger.flush()).rejects.toBeInstanceOf(AggregateError);

    // LoggerModule 停机/销毁钩子必须隔离 flush/close 失败，绝不阻断 app.close()。
    const app = await createApp(
      defineModule({
        name: "FaultyLogApp",
        imports: [LoggerModule.forRoot(brokenFormatLogger, { closeOnDestroy: true })],
      }),
    );
    await app.init();
    await expect(app.close()).resolves.toBeUndefined();
    expect(brokenFormatLogger.closed).toBe(true);
  });

  it("supports LoggerModule.forRoot() defaults, LoggerModule.forRootAsync() with DI, eager configuration validation, and dispose()", async () => {
    // 1. forRoot() 无参调用与非法参数校验。
    const defaultMod = LoggerModule.forRoot();
    expect(defaultMod.exports).toContain(STRUCTURED_LOGGER);
    expect(() => LoggerModule.forRoot("bad" as never)).toThrow(LoggerConfigurationError);
    expect(() => LoggerModule.forRoot({}, "bad" as never)).toThrow(LoggerConfigurationError);
    expect(() => LoggerModule.forRoot({}, { closeOnDestroy: "yes" as never })).toThrow(
      LoggerConfigurationError,
    );

    // 2. forRootAsync() 外层急切校验（非法 options / useFactory / imports / inject / closeOnDestroy）。
    expect(() => LoggerModule.forRootAsync(null as never)).toThrow(LoggerConfigurationError);
    expect(() => LoggerModule.forRootAsync({} as never)).toThrow(LoggerConfigurationError);
    expect(() =>
      LoggerModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
    ).toThrow(LoggerConfigurationError);
    expect(() =>
      LoggerModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never }),
    ).toThrow(LoggerConfigurationError);
    expect(() =>
      LoggerModule.forRootAsync({ useFactory: () => ({}), closeOnDestroy: 1 as never }),
    ).toThrow(LoggerConfigurationError);

    // 3. forRootAsync() 依赖 Config 与自定义模块 Provider 异步构造 StructuredLogger。
    const memory = new MemoryTransport();
    const SERVICE_NAME = createToken<string>("test:service-name");
    class AppConfig extends Config<{ readonly log: { readonly level: "debug" | "info" } }> {}
    const MetaModule = defineModule({
      name: "MetaModule",
      providers: [{ provide: SERVICE_NAME, useValue: "async-orders" }],
      exports: [SERVICE_NAME],
    });

    const asyncRoot = defineModule({
      name: "AsyncRoot",
      imports: [
        LoggerModule.forRootAsync({
          imports: [MetaModule],
          inject: [AppConfig, SERVICE_NAME],
          useFactory: async (config, serviceName) => ({
            level: config.values.log.level,
            base: { service: serviceName },
            transports: [memory],
            closeOnDestroy: true,
          }),
        }),
      ],
    });

    const app = createApp(asyncRoot, {
      config: new AppConfig({ log: { level: "debug" } }),
    });
    await app.init();
    const structured = app.get(STRUCTURED_LOGGER);
    expect(isStructuredLogger(structured)).toBe(true);
    structured.debug("async logger active", { event: "async.active" });
    expect(memory.findByEvent("async.active").length).toBe(1);
    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect(parsed.service).toBe("async-orders");
    await app.close();
    expect(structured.closed).toBe(true);

    // 4. forRootAsync() 支持直接返回已有 StructuredLogger 实例或 undefined，并拒绝非对象返回值。
    const existingMem = new MemoryTransport();
    const existing = createStructuredLogger({ transports: [existingMem] });
    const existingApp = createApp(
      defineModule({
        name: "ExistingRoot",
        imports: [LoggerModule.forRootAsync({ useFactory: () => existing })],
      }),
    );
    await existingApp.init();
    expect(existingApp.get(STRUCTURED_LOGGER)).toBe(existing);
    await existingApp.close();

    const undefApp = createApp(
      defineModule({
        name: "UndefRoot",
        imports: [LoggerModule.forRootAsync({ useFactory: () => undefined as never })],
      }),
    );
    await undefApp.init();
    expect(isStructuredLogger(undefApp.get(STRUCTURED_LOGGER))).toBe(true);
    await undefApp.close();

    const badFactoryApp = createApp(
      defineModule({
        name: "BadFactoryRoot",
        imports: [LoggerModule.forRootAsync({ useFactory: () => 123 as never })],
      }),
    );
    await expect(badFactoryApp.init()).rejects.toThrow();

    const badCloseFlagApp = createApp(
      defineModule({
        name: "BadCloseFlagRoot",
        imports: [
          LoggerModule.forRootAsync({ useFactory: () => ({ closeOnDestroy: "no" as never }) }),
        ],
      }),
    );
    await expect(badCloseFlagApp.init()).rejects.toThrow();

    // 5. dispose() 别名幂等委托给 close()。
    const dispMem = new MemoryTransport();
    const dispLogger = createStructuredLogger({ transports: [dispMem] });
    dispLogger.info("before dispose");
    await dispLogger.dispose();
    await dispLogger.dispose();
    expect(dispLogger.closed).toBe(true);
    dispLogger.info("after dispose");
    expect(dispMem.size).toBe(1);
  });

  it("short-circuits Stage 1 via minTransportWeight and preserves base < ALS < provider < child < callContext precedence", () => {
    let providerCalls = 0;
    const errorOnlyMem = new MemoryTransport({ name: "errors", level: "error" });
    const gatedLogger = createStructuredLogger({
      level: "debug",
      transports: [errorOnlyMem],
      contextProviders: [
        () => {
          providerCalls++;
          return { dynamic: 1 };
        },
      ],
    });

    expect(gatedLogger.isLevelEnabled("debug")).toBe(false);
    expect(gatedLogger.isLevelEnabled("info")).toBe(false);
    expect(gatedLogger.isLevelEnabled("warn")).toBe(false);
    expect(gatedLogger.isLevelEnabled("error")).toBe(true);

    gatedLogger.debug("skip");
    gatedLogger.info("skip");
    gatedLogger.warn("skip");
    expect(providerCalls).toBe(0);
    expect(errorOnlyMem.size).toBe(0);

    gatedLogger.error("kept", new Error("fatal"));
    expect(providerCalls).toBe(1);
    expect(errorOnlyMem.size).toBe(1);

    // 验证 base < ALS < provider < child < callContext 完整优先级以及无过滤快路径与静态 traceId 冲突保护。
    const { logger: precLogger, memory: precMem } = createTestLogger({
      base: {
        a: "base",
        b: "base",
        c: "base",
        d: "base",
        e: "base",
        traceId: "static-trace",
      },
      contextProviders: [() => ({ c: "provider", d: "provider", e: "provider" })],
    });

    const child = precLogger.child({ d: "child", e: "child", package: "billing" });
    runWithLogContext(
      {
        b: "als",
        c: "als",
        d: "als",
        e: "als",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      },
      () => {
        child.info("precedence check", { e: "call" });
        // 根 logger（无 child，有 base）+ ALS 路径
        precLogger.info("root with base and als", { e: "root-call" });
      },
    );
    // 无 ALS / 无 provider 路径（直接使用预合并 staticContext）
    const noBase = createTestLogger();
    const noBaseChild = noBase.logger.child({ k: "child" });
    noBaseChild.info("no als", { m: "call" });

    const [childRec, rootRec] = precMem.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(childRec!.a).toBe("base");
    expect(childRec!.b).toBe("als");
    expect(childRec!.c).toBe("provider");
    expect(childRec!.d).toBe("child");
    expect(childRec!.e).toBe("call");
    expect(childRec!.package).toBe("billing");
    expect(childRec!.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(childRec!.ctx_traceId).toBe("static-trace");

    expect(rootRec!.b).toBe("als");
    expect(rootRec!.c).toBe("provider");
    expect(rootRec!.e).toBe("root-call");
    expect(JSON.parse(noBase.memory.lines[0]!).k).toBe("child");
  });

  it("remains immune to __proto__ prototype pollution across logger, sanitizer, formats, and serializers", () => {
    const { logger, memory } = createTestLogger({
      mask: {
        paths: ["nested.secret"],
      },
    });

    const malicious = JSON.parse(
      '{"__proto__":{"polluted":true},"nested":{"secret":"top","__proto__":{"bad":1}}}',
    ) as Record<string, unknown>;
    runWithLogContext({}, () => {
      updateLogContext(
        JSON.parse('{"__proto__":{"alsPolluted":true},"ok":1}') as Record<string, unknown>,
      );
      logger.info("proto safe", malicious);
    });

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).bad).toBeUndefined();
    expect(({} as Record<string, unknown>).alsPolluted).toBeUndefined();

    const parsed = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect((parsed.nested as Record<string, unknown>).secret).toBe("[REDACTED]");
    expect(parsed.ok).toBe(1);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it("covers sanitizer Set/Map/sanitizeValue masking and serializeError maxDepth & unreadable getters", () => {
    // 1. sanitizer with Set + Map + paths + censor + direct sanitizeValue masking.
    const { logger, memory } = createTestLogger({
      mask: {
        paths: ["tags.*.secret", "kv.secret"],
        censor: (_val, path) => `[CENSOR:${path}]`,
      },
    });
    logger.info("containers", {
      tags: new Set([{ secret: "s1", ok: "v1" }]),
      kv: new Map([
        ["secret", "m1"],
        ["pub", "m2"],
      ]),
    });
    const rec = JSON.parse(memory.lines[0]!) as Record<string, unknown>;
    expect((rec.tags as Array<Record<string, unknown>>)[0]!.secret).toBe("[CENSOR:tags.0.secret]");
    expect((rec.kv as Record<string, unknown>).secret).toBe("[CENSOR:kv.secret]");

    const directSanitizer = createSanitizer({ fields: ["password"] });
    expect(directSanitizer.sanitizeValue("top-secret", "password")).toBe("[REDACTED]");

    // 2. serializeError: throwing getter, nested Error property, maxDepth cutoff on prop/AggregateError/cause, and non-Error cause.
    const deepLeaf = new Error("leaf");
    const errWithProp = new Error("outer", {
      cause: new Error("mid", { cause: deepLeaf }),
    }) as Error & {
      extraErr?: Error;
      broken?: unknown;
    };
    errWithProp.extraErr = new Error("extra");
    Object.defineProperty(errWithProp, "broken", {
      enumerable: true,
      get() {
        throw new Error("getter fail");
      },
    });

    const shallow = serializeError(errWithProp, 1) as Record<string, unknown>;
    expect(shallow.broken).toBe("[Unreadable: getter fail]");
    expect((shallow.extraErr as Record<string, unknown>).message).toBe("extra");
    expect((shallow.cause as Record<string, unknown>).message).toBe("mid");

    const shallowAgg = serializeError(new AggregateError([new Error("e1")], "agg"), 1) as Record<
      string,
      unknown
    >;
    expect((shallowAgg.errors as Array<Record<string, unknown>>)[0]!.message).toBe("e1");

    const nonErrCause = serializeError(new Error("top", { cause: { code: 42 } })) as Record<
      string,
      unknown
    >;
    expect(nonErrCause.cause).toEqual({ code: 42 });
  });
});
