import { describe, expect, it } from "bun:test";
import { createApp, defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import { EmailModule, Mailer, MemoryEmailTransport } from "@sunxjs/email";
import {
  BadRequestError,
  Controller,
  createSchemaAdapter,
  Get,
  HttpError,
  HttpFactory,
  HttpModule,
  NotFoundError,
  Post,
  UnprocessableEntityError,
  type HttpContext,
  type RouteContext,
  type StateKey,
} from "@sunxjs/http";
import {
  createQueueManager,
  MemoryQueueDriver,
  Process,
  Processor,
  QueueManager,
  QueueModule,
  type JobContext,
  type QueueObservation,
} from "@sunxjs/queue";
import { ScheduleModule, Scheduler } from "@sunxjs/schedule";
import {
  createStructuredLogger,
  emailTraceHook,
  isValidSpanId,
  isValidTraceId,
  MemoryTransport,
  parseTraceparent,
  runWithLogContext,
  scheduleTraceWrapper,
} from "../index.ts";
import {
  getRequestLogger,
  getRequestTrace,
  httpLogging,
  updateLogContext,
} from "../src/http/index.ts";
import {
  injectQueueTraceHeaders,
  queueLoggingObserver,
  queueTraceInterceptor,
  runJobWithLogContext,
  withJobLogContext,
} from "../src/queue/index.ts";

/** 构造轻量 `HttpContext` 测试桩，无需占用本地端口即可覆盖完整 HTTP 中间件路径。 */
function makeHttpContext(
  options: {
    method?: "GET" | "POST" | "DELETE";
    path?: string;
    routePath?: string;
    query?: string;
    headers?: Record<string, string>;
    controller?: AbortController;
    omitOnAbort?: boolean;
  } = {},
): { ctx: HttpContext; controller: AbortController; wasSignalAccessed: () => boolean } {
  const method = options.method ?? "GET";
  const path = options.path ?? "/orders/42";
  const queryStr = options.query ?? "";
  const url = `http://localhost${path}${queryStr ? `?${queryStr}` : ""}`;
  const req = new Request(url, {
    method,
    headers: options.headers,
  }) as unknown as HttpContext["req"];
  const controller = options.controller ?? new AbortController();
  const state = new Map<symbol, unknown>();
  const abortListeners = new Set<(reason?: unknown) => void>();
  let signalAccessed = false;

  controller.signal.addEventListener(
    "abort",
    () => {
      for (const listener of [...abortListeners]) {
        abortListeners.delete(listener);
        listener(controller.signal.reason);
      }
    },
    { once: true },
  );

  const query = new URLSearchParams(queryStr);
  const headers = new Headers(options.headers);
  const ctx: HttpContext = {
    req,
    request: req,
    method,
    path,
    params: {},
    query,
    headers,
    rawParams: {},
    searchParams: query,
    requestHeaders: headers,
    route: {
      method,
      path: options.routePath ?? "/orders/:id",
      controller: "OrdersController",
      handler: "get",
      module: "OrdersModule",
      metadata: new Map(),
      sse: false,
    },
    state,
    get<T>(key: StateKey<T>): T | undefined {
      return state.get(key) as T | undefined;
    },
    has(key: StateKey<unknown>): boolean {
      return state.has(key);
    },
    set<T>(key: StateKey<T>, value: T): void {
      state.set(key, value);
    },
    delete(key: StateKey<unknown>): boolean {
      return state.delete(key);
    },
    cookies: {} as HttpContext["cookies"],
    session: {} as HttpContext["session"],
    ip: "127.0.0.1",
    get signal(): AbortSignal {
      signalAccessed = true;
      return controller.signal;
    },
    onAbort(listener: (reason?: unknown) => void): () => void {
      if (controller.signal.aborted) {
        listener(controller.signal.reason);
        return () => {};
      }
      abortListeners.add(listener);
      return () => {
        abortListeners.delete(listener);
      };
    },
    scope: {} as HttpContext["scope"],
    abort: (reason?: unknown) => controller.abort(reason),
    json: (value, init) => Response.json(value, init),
    text: (value, init) => new Response(value, init),
    html: (value, init) => new Response(value, init),
    redirect: (location, status = 302) => Response.redirect(location, status),
    noContent: (init) => new Response(null, { status: 204, ...init }),
  };

  if (options.omitOnAbort) {
    delete (ctx as { onAbort?: unknown }).onAbort;
  }

  return { ctx, controller, wasSignalAccessed: () => signalAccessed };
}

describe("@sunxjs/logger/http middleware", () => {
  it("propagates traceId/spanId/requestId to downstream singleton services and sets response headers", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "debug", transports: [memory] });

    @Injectable(LOGGER)
    class OrderService {
      constructor(private readonly log: Logger) {}
      load(orderId: string): void {
        this.log.info("Loaded order", { event: "order.loaded", orderId });
      }
    }

    const app = await createApp(defineModule({ name: "App", providers: [OrderService] }), {
      logger,
    });
    await app.init();
    // 清除 Core 启动诊断 debug 日志，聚焦断言本次 HTTP 请求产生的 3 条日志。
    memory.clear();
    const orderService = app.get(OrderService);

    const mw = httpLogging(logger, {
      logStart: true,
      exposeRequestIdHeader: true,
      exposeTraceparentHeader: true,
      includeUserAgent: true,
      includeQuery: true,
      extraContext: () => ({ region: "cn-east" }),
    });

    const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const incomingParentSpanId = "00f067aa0ba902b7";
    const { ctx } = makeHttpContext({
      method: "GET",
      path: "/orders/42",
      query: "expand=items",
      headers: {
        traceparent: `00-${incomingTraceId}-${incomingParentSpanId}-01`,
        "x-request-id": "req-from-edge",
        "user-agent": "sunx-test/1.0",
      },
    });

    const response = await mw.handle(ctx, async () => {
      // 鉴权中间件动态补充用户 ID，无需重新包裹回调。
      updateLogContext({ userId: "usr_99" });
      orderService.load("ord_42");
      expect(getRequestLogger(ctx)).toBeDefined();
      return Response.json({ ok: true }, { status: 200 });
    });

    const trace = getRequestTrace(ctx);
    expect(trace).toBeDefined();
    expect(trace!.traceId).toBe(incomingTraceId);
    expect(trace!.parentSpanId).toBe(incomingParentSpanId);
    expect(trace!.spanId).not.toBe(incomingParentSpanId);
    expect(trace!.requestId).toBe("req-from-edge");
    expect(response.headers.get("x-request-id")).toBe("req-from-edge");
    expect(response.headers.get("traceparent")).toBe(trace!.traceparent);

    // 验证 started / 单例 service 内部日志 / completed 全部共享同一 traceId、spanId 与 requestId。
    expect(memory.size).toBe(3);
    const [started, serviceLog, completed] = memory.lines.map(
      (l) => JSON.parse(l) as Record<string, unknown>,
    );
    expect(started!.event).toBe("http.request.started");
    expect(serviceLog!.event).toBe("order.loaded");
    expect(serviceLog!.traceId).toBe(incomingTraceId);
    expect(serviceLog!.spanId).toBe(trace!.spanId);
    expect(serviceLog!.requestId).toBe("req-from-edge");
    expect(serviceLog!.userId).toBe("usr_99");

    expect(completed!.event).toBe("http.request.completed");
    expect(completed!.package).toBe("http");
    expect(completed!.route).toBe("/orders/:id");
    expect(completed!.status).toBe(200);
    expect(completed!.userAgent).toBe("sunx-test/1.0");
    expect(completed!.query).toBe("expand=items");
    expect(completed!.region).toBe("cn-east");
    expect(typeof completed!.duration).toBe("number");

    await app.close();
  });

  it("automatically reuses active OpenTelemetry traceId/spanId from StructuredLogger contextProviders", async () => {
    const otelTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const otelSpanId = "bbbbbbbbbbbbbbbb";
    let activeSpan: { traceId: string; spanId: string } | undefined;

    const memory = new MemoryTransport();
    const logger = createStructuredLogger({
      level: "info",
      transports: [memory],
      contextProviders: [() => activeSpan],
    });

    const mw = httpLogging(logger, { exposeTraceparentHeader: true });
    const { ctx } = makeHttpContext({ path: "/checkout" });

    // 模拟外层 httpTelemetry(otel) 激活 Span 后调用 httpLogging。
    activeSpan = { traceId: otelTraceId, spanId: otelSpanId };
    const response = await mw.handle(ctx, async () => {
      // 模拟业务内部子 Span 切换 spanId，日志自动跟随最新活跃 spanId！
      activeSpan = { traceId: otelTraceId, spanId: "cccccccccccccccc" };
      logger.info("inside child span", { event: "checkout.charge" });
      activeSpan = { traceId: otelTraceId, spanId: otelSpanId };
      return new Response("ok");
    });

    const trace = getRequestTrace(ctx)!;
    expect(trace.traceId).toBe(otelTraceId);
    expect(trace.spanId).toBe(otelSpanId);
    expect(response.headers.get("traceparent")).toBe(`00-${otelTraceId}-${otelSpanId}-01`);

    const [childLog, accessLog] = memory.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(childLog!.traceId).toBe(otelTraceId);
    expect(childLog!.spanId).toBe("cccccccccccccccc");
    expect(accessLog!.traceId).toBe(otelTraceId);
    expect(accessLog!.spanId).toBe(otelSpanId);
  });

  it("handles ignore, unsafe x-request-id rejection, immutable Response.redirect headers, HttpError, unexpected errors, and abort", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "info", transports: [memory] });
    const mw = httpLogging(logger, {
      ignore: (ctx) => ctx.path === "/health",
    });

    // 1. ignore 跳过 /health。
    const health = makeHttpContext({ path: "/health" });
    await mw.handle(health.ctx, async () => new Response("ok"));
    expect(memory.size).toBe(0);

    // 2. 含空白/超长非法字符的 x-request-id 被拒绝并重新生成安全 ID；Response.redirect 不可变头无损克隆。
    const redir = makeHttpContext({
      path: "/old",
      headers: { "x-request-id": "bad value with spaces" },
    });
    const redirResp = await mw.handle(redir.ctx, async () =>
      Response.redirect("https://sunx.dev/new", 302),
    );
    expect(redirResp.status).toBe(302);
    const reqId = redirResp.headers.get("x-request-id");
    expect(reqId).toBeTruthy();
    expect(reqId).not.toContain("bad");

    // 3. 4xx HttpError 记录为 warn（仅在显式提供业务 code 时附 errorCode，不打冗余错误堆栈）。
    const notFound = makeHttpContext({ path: "/missing" });
    await expect(
      mw.handle(notFound.ctx, async () => {
        throw new HttpError(404, "Not found");
      }),
    ).rejects.toThrow("Not found");
    const last404 = JSON.parse(memory.lines.at(-1)!) as Record<string, unknown>;
    expect(last404.level).toBe("warn");
    expect(last404.event).toBe("http.request.failed");
    expect(last404.status).toBe(404);
    expect(last404.error).toBeUndefined();
    expect(last404.errorCode).toBeUndefined();

    const codedNotFound = makeHttpContext({ path: "/missing-coded" });
    await expect(
      mw.handle(codedNotFound.ctx, async () => {
        throw new HttpError(404, "Missing item", { code: "ITEM_NOT_FOUND" });
      }),
    ).rejects.toThrow("Missing item");
    const lastCoded404 = JSON.parse(memory.lines.at(-1)!) as Record<string, unknown>;
    expect(lastCoded404.level).toBe("warn");
    expect(lastCoded404.errorCode).toBe("ITEM_NOT_FOUND");

    // 4. 非 HttpError 异常记录为 error 并保留堆栈。
    const boom = makeHttpContext({ path: "/crash" });
    await expect(
      mw.handle(boom.ctx, async () => {
        throw new Error("db down");
      }),
    ).rejects.toThrow("db down");
    const last500 = JSON.parse(memory.lines.at(-1)!) as Record<string, unknown>;
    expect(last500.level).toBe("error");
    expect(last500.status).toBe(500);
    expect((last500.error as Record<string, unknown>).message).toBe("db down");

    // 5. 请求超时/取消触发 http.request.aborted（单次结算）。
    const aborted = makeHttpContext({ path: "/slow" });
    const pending = mw.handle(aborted.ctx, () => {
      aborted.controller.abort(new HttpError(504, "Gateway timeout"));
      return Promise.resolve(new Response("late", { status: 200 }));
    });
    await pending;
    const abortLog = JSON.parse(memory.lines.at(-1)!) as Record<string, unknown>;
    expect(abortLog.event).toBe("http.request.aborted");
    expect(abortLog.level).toBe("error");
    expect(abortLog.timedOut).toBe(true);
    expect(abortLog.status).toBe(504);

    // 6. 显式 resolveTrace、generateRequestId、普通客户端取消（499 warn）与钩子/Logger 异常隔离。
    const customMw = httpLogging(logger, {
      ignore: () => {
        throw new Error("ignore crash");
      },
      resolveTrace: () => ({ traceId: "11111111111111111111111111111111" }),
      generateRequestId: () => "custom-req-id",
      trustRequestId: false,
      levelForStatus: () => "debug",
      extraContext: () => {
        throw new Error("extra crash");
      },
    });
    const clientAbort = makeHttpContext({ path: "/stream" });
    await customMw.handle(clientAbort.ctx, () => {
      clientAbort.controller.abort(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
      return Promise.resolve(new Response("ok"));
    });
    expect(getRequestTrace(clientAbort.ctx)?.requestId).toBe("custom-req-id");
    expect(getRequestTrace(clientAbort.ctx)?.traceId).toBe("11111111111111111111111111111111");
    const timeoutLog = JSON.parse(memory.lines.at(-1)!) as Record<string, unknown>;
    expect(timeoutLog.timedOut).toBe(true);
    expect(timeoutLog.status).toBe(504);

    const normalAbort = makeHttpContext({ path: "/cancel" });
    await customMw.handle(normalAbort.ctx, () => {
      normalAbort.controller.abort("client disconnect");
      return Promise.resolve(new Response("ok"));
    });
    const cancelLog = JSON.parse(memory.lines.at(-1)!) as Record<string, unknown>;
    expect(cancelLog.status).toBe(499);
    expect(cancelLog.level).toBe("warn");
  });

  it("uses passive ctx.onAbort without touching ctx.signal, supports legacy signal fallback, and skips buildBaseFields when level is disabled", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "error", transports: [memory] });
    let extraCalls = 0;

    const mw = httpLogging(logger, {
      logStart: true,
      exposeRequestIdHeader: false,
      exposeTraceparentHeader: true,
      extraContext: () => {
        extraCalls++;
        return { tag: "should-not-run" };
      },
    });

    // 1. 正常请求走被动 onAbort 且不触发 ctx.signal；200 info 被级别门控跳过，不调用 extraContext。
    const fast = makeHttpContext({ path: "/fast" });
    const fastResp = await mw.handle(fast.ctx, async () => new Response("ok", { status: 200 }));
    expect(fast.wasSignalAccessed()).toBe(false);
    expect(fastResp.headers.get("traceparent")).toBeTruthy();
    expect(fastResp.headers.get("x-request-id")).toBeNull();
    expect(extraCalls).toBe(0);
    expect(memory.size).toBe(0);

    // 2. 兼容缺少 onAbort 的自定义测试桩，安全回退到 ctx.signal.addEventListener。
    const warnMem = new MemoryTransport();
    const warnLogger = createStructuredLogger({ level: "warn", transports: [warnMem] });
    const fallbackMw = httpLogging(warnLogger);
    const legacy = makeHttpContext({ path: "/legacy-abort", omitOnAbort: true });
    await fallbackMw.handle(legacy.ctx, () => {
      legacy.controller.abort("legacy cancel");
      return Promise.resolve(new Response("late"));
    });
    expect(legacy.wasSignalAccessed()).toBe(true);
    expect(warnMem.findByEvent("http.request.aborted").length).toBe(1);

    // 3. 响应头不可变（Headers.set 抛出 TypeError）时无损克隆 Response 并写入 x-request-id 与 traceparent。
    const cloneMem = new MemoryTransport();
    const cloneLogger = createStructuredLogger({ level: "info", transports: [cloneMem] });
    const cloneMw = httpLogging(cloneLogger, {
      exposeRequestIdHeader: true,
      exposeTraceparentHeader: true,
    });
    const imm = makeHttpContext({ path: "/immutable", headers: { "x-request-id": "req-imm" } });
    const immResp = await cloneMw.handle(imm.ctx, async () => {
      const resp = new Response("immutable-body", { status: 201, headers: { "x-orig": "1" } });
      Object.defineProperty(resp.headers, "set", {
        value: () => {
          throw new TypeError("Headers are immutable");
        },
      });
      return resp;
    });
    expect(immResp.status).toBe(201);
    expect(immResp.headers.get("x-orig")).toBe("1");
    expect(immResp.headers.get("x-request-id")).toBe("req-imm");
    expect(parseTraceparent(immResp.headers.get("traceparent"))).toBeDefined();
    expect(await immResp.text()).toBe("immutable-body");
  });

  it("integrates end-to-end with HttpFactory.create + app.use(httpLogging) + app.inject() across 200/400/404/422/500 and unmatched 404", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "info", transports: [memory] });

    @Injectable(LOGGER)
    class ItemService {
      constructor(private readonly log: Logger) {}
      fetch(id: string): { id: string } {
        this.log.info("Fetching item", { event: "item.fetched", itemId: id });
        return { id };
      }
    }

    @Controller("/items")
    @Injectable(ItemService)
    class ItemsController {
      constructor(private readonly items: ItemService) {}

      @Get("/ok")
      ok() {
        return this.items.fetch("it_1");
      }

      @Get("/bad")
      bad() {
        throw new BadRequestError("Invalid query");
      }

      @Get("/missing")
      missing() {
        throw new NotFoundError("Item not found");
      }

      @Get("/unprocessable")
      unprocessable() {
        throw new UnprocessableEntityError("Validation failed");
      }

      @Get("/crash")
      crash() {
        throw new Error("unexpected db failure");
      }
    }

    const AppModule = defineModule({
      name: "HttpE2EApp",
      imports: [HttpModule.forRoot({ controllers: [ItemsController] })],
      providers: [ItemService, ItemsController],
    });

    const app = await HttpFactory.create(AppModule, { logger });
    app.use(httpLogging(logger, { exposeRequestIdHeader: true, exposeTraceparentHeader: true }));
    app.enableShutdownHooks({ onAfterClose: () => logger.close() });

    const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const incomingParentSpan = "00f067aa0ba902b7";

    // 1. 正常 200 请求：响应头与业务 Service 日志、访问日志全链路关联。
    const okRes = await app.inject({
      method: "GET",
      path: "/items/ok",
      headers: {
        traceparent: `00-${incomingTraceId}-${incomingParentSpan}-01`,
        "x-request-id": "req-e2e-200",
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-request-id")).toBe("req-e2e-200");
    const okTp = parseTraceparent(okRes.headers.get("traceparent"))!;
    expect(okTp.traceId).toBe(incomingTraceId);

    const svcLog = JSON.parse(memory.findByEvent("item.fetched")[0]!.formatted) as Record<
      string,
      unknown
    >;
    expect(svcLog.traceId).toBe(incomingTraceId);
    expect(svcLog.spanId).toBe(okTp.spanId);
    expect(svcLog.requestId).toBe("req-e2e-200");

    // 2. 400 / 404 / 422 错误响应全部由内层 ErrorFilter 转为 Response 后经过 httpLogging，完整回写 x-request-id 与 traceparent。
    for (const [path, expectedStatus] of [
      ["/items/bad", 400],
      ["/items/missing", 404],
      ["/items/unprocessable", 422],
    ] as const) {
      const res = await app.inject({ method: "GET", path });
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get("x-request-id")).toBeTruthy();
      expect(parseTraceparent(res.headers.get("traceparent"))).toBeDefined();
    }

    // 3. 500 未捕获异常：响应携带 x-request-id/traceparent，且 ErrorFilter 输出的 http.error.unhandled 携带完全一致的追踪字段。
    memory.clear();
    const errRes = await app.inject({
      method: "GET",
      path: "/items/crash",
      headers: { "x-request-id": "req-e2e-500" },
    });
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("x-request-id")).toBe("req-e2e-500");
    const errTp = parseTraceparent(errRes.headers.get("traceparent"))!;
    expect(isValidTraceId(errTp.traceId)).toBe(true);

    const unhandledLogs = memory.findByEvent("http.error.unhandled");
    expect(unhandledLogs.length).toBe(1);
    const unhandled = JSON.parse(unhandledLogs[0]!.formatted) as Record<string, unknown>;
    expect(unhandled.traceId).toBe(errTp.traceId);
    expect(unhandled.spanId).toBe(errTp.spanId);
    expect(unhandled.requestId).toBe("req-e2e-500");

    // 4. 未匹配路由 404：记录 route: "<unmatched>" 且响应头同样回写 x-request-id/traceparent。
    memory.clear();
    const unmatchedRes = await app.inject({ method: "GET", path: "/no-such-route" });
    expect(unmatchedRes.status).toBe(404);
    expect(unmatchedRes.headers.get("x-request-id")).toBeTruthy();
    expect(parseTraceparent(unmatchedRes.headers.get("traceparent"))).toBeDefined();
    const unmatchedLog = JSON.parse(
      memory.findByEvent("http.request.completed")[0]!.formatted,
    ) as Record<string, unknown>;
    expect(unmatchedLog.route).toBe("<unmatched>");
    expect(unmatchedLog.status).toBe(404);
    expect(unmatchedLog.level).toBe("warn");

    // 5. enableShutdownHooks({ onAfterClose: () => logger.close() }) 在 app.close() 完成后自动关闭 logger。
    expect(logger.closed).toBe(false);
    await app.close();
    expect(logger.closed).toBe(true);
  });

  it("resolves getRequestLogger(ctx) and getRequestTrace(ctx) on schema-validated routes (HandlerInput wrapper)", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "info", transports: [memory] });

    const bodySchema = createSchemaAdapter<{ readonly title: string }>((input) => {
      if (
        typeof input === "object" &&
        input !== null &&
        typeof (input as Record<string, unknown>).title === "string"
      ) {
        return { value: { title: (input as { title: string }).title } };
      }
      return { issues: [{ message: "title required" }] };
    });

    @Controller("/validated")
    class ValidatedController {
      @Post("/items", { body: bodySchema })
      create(ctx: RouteContext<{ body: typeof bodySchema }>) {
        const reqLogger = getRequestLogger(ctx);
        const trace = getRequestTrace(ctx);
        reqLogger?.info("Validated handler log", {
          event: "validated.created",
          title: ctx.body.title,
        });
        return {
          title: ctx.body.title,
          hasLogger: reqLogger !== undefined,
          requestId: trace?.requestId ?? null,
          traceId: trace?.traceId ?? null,
        };
      }
    }

    const app = await HttpFactory.create(
      defineModule({
        name: "ValidatedLoggerApp",
        imports: [HttpModule.forRoot({ controllers: [ValidatedController] })],
        providers: [ValidatedController],
      }),
      { logger },
    );
    app.use(httpLogging(logger, { exposeRequestIdHeader: true }));

    try {
      const res = await app.inject({
        method: "POST",
        path: "/validated/items",
        headers: { "x-request-id": "req-validated-1" },
        json: { title: "hello" },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        title: string;
        hasLogger: boolean;
        requestId: string | null;
        traceId: string | null;
      };
      expect(body.title).toBe("hello");
      expect(body.hasLogger).toBe(true);
      expect(body.requestId).toBe("req-validated-1");
      expect(isValidTraceId(body.traceId)).toBe(true);
      expect(memory.findByEvent("validated.created").length).toBe(1);
    } finally {
      await app.close();
      await logger.close();
    }
  });
});

describe("@sunxjs/logger/queue end-to-end trace propagation", () => {
  it("propagates HTTP traceId and requestId across @sunxjs/queue enqueue -> worker consumption", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "debug", transports: [memory] });
    const observer = queueLoggingObserver(logger);

    const manager = createQueueManager({
      driver: new MemoryQueueDriver(),
      logger,
      observers: [observer],
    });

    const queue = manager.queue<{ orderId: string }>("orders");
    let workerObservedTraceId: string | undefined;
    let workerObservedParentSpanId: string | undefined;

    manager.registerWorker<{ orderId: string }>(
      "orders",
      withJobLogContext(async (job) => {
        logger.info("Processing receipt email", {
          event: "receipt.sending",
          orderId: job.data.orderId,
        });
        const parsed = parseTraceparent(job.headers.traceparent);
        workerObservedTraceId = parsed?.traceId;
        workerObservedParentSpanId = parsed?.spanId;
      }),
    );
    await manager.start();

    const httpMw = httpLogging(logger);
    const { ctx } = makeHttpContext({ method: "POST", path: "/orders" });

    let httpTraceId = "";
    let httpSpanId = "";
    let httpRequestId = "";

    await httpMw.handle(ctx, async () => {
      const trace = getRequestTrace(ctx)!;
      httpTraceId = trace.traceId;
      httpSpanId = trace.spanId;
      httpRequestId = trace.requestId;

      await queue.enqueue(
        "send-receipt",
        { orderId: "ord_777" },
        { headers: injectQueueTraceHeaders({ "x-custom": "1" }) },
      );
      return Response.json({ queued: true }, { status: 202 });
    });

    // 等待内存队列 worker 消费完成。
    for (let i = 0; i < 40 && memory.findByEvent("receipt.sending").length === 0; i++) {
      await Bun.sleep(10);
    }

    await manager.dispose();

    expect(workerObservedTraceId).toBe(httpTraceId);
    expect(workerObservedParentSpanId).toBe(httpSpanId);

    const receiptLogs = memory.findByEvent("receipt.sending");
    expect(receiptLogs.length).toBe(1);
    const workerLog = JSON.parse(receiptLogs[0]!.formatted) as Record<string, unknown>;
    expect(workerLog.traceId).toBe(httpTraceId);
    expect(workerLog.requestId).toBe(httpRequestId);
    expect(workerLog.spanId).not.toBe(httpSpanId);
    expect(workerLog.parentSpanId).toBe(httpSpanId);
    expect(workerLog.queue).toBe("orders");
    expect(workerLog.jobName).toBe("send-receipt");

    // 验证 queueLoggingObserver 输出了 enqueued / started / completed 事件。
    expect(memory.findByEvent("queue.job.enqueued").length).toBeGreaterThanOrEqual(1);
    expect(memory.findByEvent("queue.job.completed").length).toBeGreaterThanOrEqual(1);
  });

  it("handles queueLoggingObserver retrying/failed/deadLettered/timedOut and runJobWithLogContext directly", () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "debug", transports: [memory] });
    const observer = queueLoggingObserver(logger, { logLifecycleDebug: false });

    const base: Omit<QueueObservation, "kind"> = {
      queue: "mail",
      jobId: "j1",
      jobName: "send",
      attempt: 2,
      maxAttempts: 3,
      timestamp: Date.now(),
    };

    observer.record({ ...base, kind: "enqueued" }); // logLifecycleDebug=false 忽略
    observer.record({ ...base, kind: "retrying", delay: 500 });
    observer.record({ ...base, kind: "failed", duration: 12, error: new Error("smtp down") });
    observer.record({
      ...base,
      kind: "deadLettered",
      reason: "exhausted",
      error: new Error("exhausted"),
    });
    observer.record({ ...base, kind: "timedOut", duration: 3000, error: new Error("timeout") });

    expect(memory.findByEvent("queue.job.enqueued").length).toBe(0);
    expect(memory.findByEvent("queue.job.retrying").length).toBe(1);
    expect(memory.findByEvent("queue.job.failed").length).toBe(1);
    expect(memory.findByEvent("queue.job.deadLettered").length).toBe(1);
    expect(memory.findByEvent("queue.job.timedOut").length).toBe(1);

    // 验证 injectQueueTraceHeaders 不覆盖显式头，以及 runJobWithLogContext extraContext 隔离。
    const headers = runWithLogContext(
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        requestId: "req-als",
      },
      () => injectQueueTraceHeaders({ Traceparent: "custom", "X-Request-Id": "req-explicit" }),
    );
    expect(headers.Traceparent).toBe("custom");
    expect(headers["X-Request-Id"]).toBe("req-explicit");

    const result = runJobWithLogContext(
      {
        id: "j2",
        queue: "q",
        name: "work",
        data: {},
        headers: {},
        attempt: 1,
        maxAttempts: 1,
        createdAt: 0,
        startedAt: 0,
        signal: new AbortController().signal,
        scope: {} as never,
        log: () => {},
      },
      () => {
        logger.info("manual job run", { event: "job.manual" });
        return "done";
      },
      {
        extraContext: () => ({ workerHost: "node-a" }),
      },
    );
    expect(result).toBe("done");
    const manualParsed = JSON.parse(memory.findByEvent("job.manual")[0]!.formatted) as Record<
      string,
      unknown
    >;
    expect(manualParsed.workerHost).toBe("node-a");

    // extraContext 与底层 logger 抛错均被完全隔离。
    const brokenLogger: Logger = {
      level: "debug",
      debug() {
        throw new Error("log fail");
      },
      info() {
        throw new Error("log fail");
      },
      warn() {
        throw new Error("log fail");
      },
      error() {
        throw new Error("log fail");
      },
      child() {
        return brokenLogger;
      },
    };
    const brokenObs = queueLoggingObserver(brokenLogger);
    expect(() => brokenObs.record({ ...base, kind: "completed", duration: 1 })).not.toThrow();

    expect(
      runJobWithLogContext(
        {
          id: "j3",
          queue: "q",
          name: "work",
          data: {},
          headers: {},
          attempt: 1,
          maxAttempts: 1,
          createdAt: 0,
          startedAt: 0,
          signal: new AbortController().signal,
          scope: {} as never,
          log: () => {},
        },
        () => "ok",
        {
          extraContext: () => {
            throw new Error("extra boom");
          },
        },
      ),
    ).toBe("ok");

    // 验证 queueLoggingObserver 的 events 白名单过滤，避免与 QueueManager 内置日志重复。
    const filteredMem = new MemoryTransport();
    const filteredLogger = createStructuredLogger({ level: "debug", transports: [filteredMem] });
    const filteredObs = queueLoggingObserver(filteredLogger, {
      events: ["completed", "deadLettered"],
    });
    filteredObs.record({ ...base, kind: "enqueued" });
    filteredObs.record({ ...base, kind: "started" });
    filteredObs.record({ ...base, kind: "retrying", delay: 100 });
    filteredObs.record({ ...base, kind: "failed", error: new Error("err") });
    filteredObs.record({ ...base, kind: "timedOut", error: new Error("to") });
    filteredObs.record({ ...base, kind: "completed", duration: 5 });
    filteredObs.record({ ...base, kind: "deadLettered", reason: "max", error: new Error("dl") });
    expect(filteredMem.entries.map((e) => e.event)).toEqual([
      "queue.job.completed",
      "queue.job.deadLettered",
    ]);
  });

  it("propagates trace automatically via queueTraceInterceptor() for both @Processor and registerWorker without per-handler boilerplate", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "info", transports: [memory] });

    @Processor("emails")
    @Injectable(LOGGER)
    class EmailProcessor {
      constructor(private readonly log: Logger) {}

      @Process("welcome")
      async onWelcome(job: JobContext<{ userId: string }>): Promise<void> {
        this.log.info("Sending welcome email", {
          event: "email.welcome.sent",
          userId: job.data.userId,
        });
      }
    }

    const AppModule = defineModule({
      name: "QueueInterceptorApp",
      imports: [
        QueueModule.forRoot({
          driver: new MemoryQueueDriver(),
          interceptors: [
            queueTraceInterceptor({ extraContext: () => ({ consumer: "interceptor" }) }),
          ],
        }),
      ],
      providers: [EmailProcessor],
    });

    const app = createApp(AppModule, { logger });
    await app.init();
    const manager = app.get(QueueManager);

    // 同时注册一个函数式 Worker，验证拦截器同样覆盖 registerWorker。
    manager.registerWorker<{ orderId: string }>("audit", async (job) => {
      logger.info("Audit recorded", {
        event: "audit.recorded",
        orderId: job.data.orderId,
        explicitHeaderKept: job.headers["x-request-id"],
      });
    });
    await app.start();

    const originTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const originSpanId = "00f067aa0ba902b7";

    await runWithLogContext(
      { traceId: originTraceId, spanId: originSpanId, requestId: "req-auto-1" },
      async () => {
        // 零手动 injectQueueTraceHeaders() 样板代码！
        await manager.queue<{ userId: string }>("emails").enqueue("welcome", { userId: "u_88" });
        // 显式传入的 x-request-id 不被拦截器覆盖。
        await manager
          .queue<{ orderId: string }>("audit")
          .enqueue(
            "record",
            { orderId: "ord_99" },
            { headers: { "x-request-id": "req-explicit-keep" } },
          );
      },
    );

    for (
      let i = 0;
      i < 50 &&
      (memory.findByEvent("email.welcome.sent").length === 0 ||
        memory.findByEvent("audit.recorded").length === 0);
      i++
    ) {
      await Bun.sleep(10);
    }

    await app.close();

    const procLog = JSON.parse(memory.findByEvent("email.welcome.sent")[0]!.formatted) as Record<
      string,
      unknown
    >;
    expect(procLog.traceId).toBe(originTraceId);
    expect(procLog.parentSpanId).toBe(originSpanId);
    expect(procLog.spanId).not.toBe(originSpanId);
    expect(procLog.requestId).toBe("req-auto-1");
    expect(procLog.queue).toBe("emails");
    expect(procLog.jobName).toBe("welcome");
    expect(procLog.consumer).toBe("interceptor");

    const workerLog = JSON.parse(memory.findByEvent("audit.recorded")[0]!.formatted) as Record<
      string,
      unknown
    >;
    expect(workerLog.traceId).toBe(originTraceId);
    expect(workerLog.requestId).toBe("req-explicit-keep");
    expect(workerLog.explicitHeaderKept).toBe("req-explicit-keep");
  });
});

describe("Cross-module zero-dep propagators (@sunxjs/schedule & @sunxjs/email)", () => {
  it("integrates scheduleTraceWrapper() with ScheduleModule and emailTraceHook() with EmailModule", async () => {
    const memory = new MemoryTransport();
    const logger = createStructuredLogger({ level: "info", transports: [memory] });
    const emailTransport = new MemoryEmailTransport();

    const AppModule = defineModule({
      name: "ScheduleEmailApp",
      imports: [
        ScheduleModule.forRoot({
          autoStart: false,
          wrapExecution: scheduleTraceWrapper(),
        }),
        EmailModule.forRoot({
          transport: emailTransport,
          from: "no-reply@sunx.dev",
          onBeforeSend: emailTraceHook(),
        }),
      ],
    });

    const app = createApp(AppModule, { logger });
    await app.init();
    const scheduler = app.get(Scheduler);
    const mailer = app.get(Mailer);

    scheduler.add(
      { id: "daily-digest", kind: "interval", milliseconds: 60_000, enabled: false },
      async () => {
        logger.info("Sending daily digest", { event: "digest.run" });
        await mailer.send({
          to: "user@sunx.dev",
          subject: "Daily Digest",
          text: "Hello",
        });
      },
    );

    await scheduler.trigger("daily-digest");
    await scheduler.trigger("daily-digest");

    // 验证在显式 ALS 请求上下文中发信时同时注入 traceparent 与 X-Request-Id，且不覆盖调用方显式头。
    await runWithLogContext(
      {
        traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        spanId: "bbbbbbbbbbbbbbbb",
        requestId: "req-mail-42",
      },
      async () => {
        await mailer.send({
          to: "alice@sunx.dev",
          subject: "Receipt",
          text: "Thanks",
        });
        await mailer.send({
          to: "bob@sunx.dev",
          subject: "Custom",
          text: "Hi",
          headers: { "X-Request-Id": "req-custom-override" },
        });
      },
    );

    await app.close();

    // 1. 两次调度触发分别拥有独立合法 traceId/spanId，并携带 scheduleId/scheduleName/runId/attempt。
    const digestLogs = memory
      .findByEvent("digest.run")
      .map((r) => JSON.parse(r.formatted) as Record<string, unknown>);
    expect(digestLogs.length).toBe(2);
    expect(isValidTraceId(digestLogs[0]!.traceId)).toBe(true);
    expect(isValidSpanId(digestLogs[0]!.spanId)).toBe(true);
    expect(digestLogs[0]!.traceId).not.toBe(digestLogs[1]!.traceId);
    expect(digestLogs[0]!.scheduleId).toBe("daily-digest");
    expect(digestLogs[0]!.scheduleName).toBe("daily-digest");
    expect(typeof digestLogs[0]!.runId).toBe("string");
    expect(digestLogs[0]!.attempt).toBe(1);

    // 2. 调度任务内发出的邮件自动携带该次调度的 traceparent。
    const sent = emailTransport.outbox;
    expect(sent.length).toBe(4);
    expect(sent[0]!.message.headers.traceparent).toBe(
      `00-${digestLogs[0]!.traceId as string}-${digestLogs[0]!.spanId as string}-01`,
    );

    // 3. HTTP/ALS 上下文内发出的邮件携带 traceparent 与 X-Request-Id，显式头不被覆盖。
    expect(sent[2]!.message.headers.traceparent).toBe(
      "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
    );
    expect(sent[2]!.message.headers["X-Request-Id"]).toBe("req-mail-42");
    expect(sent[3]!.message.headers["X-Request-Id"]).toBe("req-custom-override");
  });
});
