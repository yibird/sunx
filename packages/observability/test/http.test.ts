import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "bun:test";
import { createLogger, defineModule } from "@sunxjs/core";
import {
  defineController,
  ErrorFilter,
  HttpError,
  HttpFactory,
  HttpModule,
  HttpValidationError,
  type HttpContext,
  type HttpNext,
} from "@sunxjs/http";
import {
  httpTelemetry,
  type Telemetry,
  type TelemetryAttributes,
  type TelemetrySpan,
  type TelemetryStartSpanOptions,
} from "../index.ts";

interface SpanRecord {
  name: string;
  attributes: TelemetryAttributes | undefined;
  options: TelemetryStartSpanOptions | undefined;
  setAttributesCalls: TelemetryAttributes[];
  errors: unknown[];
  ends: TelemetryAttributes[];
  events: string[];
}

interface CounterRecord {
  name: string;
  value: number;
  attributes: TelemetryAttributes | undefined;
}

interface HistogramRecord {
  name: string;
  value: number;
  attributes: TelemetryAttributes | undefined;
}

function recordingTelemetry() {
  const spans: SpanRecord[] = [];
  const counters: CounterRecord[] = [];
  const histograms: HistogramRecord[] = [];
  const telemetry: Telemetry = {
    startSpan(name, attributes, options) {
      const span: SpanRecord = {
        name,
        attributes,
        options,
        setAttributesCalls: [],
        errors: [],
        ends: [],
        events: [],
      };
      spans.push(span);
      return {
        setAttributes(value) {
          span.setAttributesCalls.push(value);
          span.events.push("setAttributes");
        },
        recordError(error) {
          span.errors.push(error);
          span.events.push("recordError");
        },
        end(value) {
          span.ends.push(value ?? {});
          span.events.push("end");
        },
      };
    },
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };
  return { telemetry, spans, counters, histograms };
}

const makeCtx = (method: string, path?: string, signal?: AbortSignal): HttpContext =>
  ({
    method,
    route: path === undefined ? undefined : { path },
    signal,
  }) as unknown as HttpContext;

test("httpTelemetry records spans, counters and durations for successful requests", async () => {
  const { telemetry, spans, counters, histograms } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry);
  const response = await middleware.handle(
    makeCtx("GET", "/users/:id"),
    async () => new Response("ok", { status: 201 }),
  );

  expect(response.status).toBe(201);
  expect(spans).toHaveLength(1);
  expect(spans[0]).toMatchObject({
    name: "http.server.request",
    attributes: { "http.request.method": "GET", "http.route": "/users/:id" },
    events: ["setAttributes", "end"],
  });
  expect(spans[0]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/users/:id",
    "http.response.status_code": 201,
    "http.response.outcome": "success",
  });
  expect(spans[0]!.ends).toHaveLength(1);
  expect(counters).toEqual([
    {
      name: "http.server.requests",
      value: 1,
      attributes: {
        "http.request.method": "GET",
        "http.route": "/users/:id",
        "http.response.status_code": 201,
        "http.response.outcome": "success",
      },
    },
  ]);
  expect(histograms[0]).toMatchObject({ name: "http.server.duration" });
  expect(histograms[0]!.value).toBeGreaterThanOrEqual(0);
});

test("httpTelemetry records 4xx client_error and 5xx server_error responses accurately", async () => {
  const { telemetry, spans, counters } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry);

  await middleware.handle(
    makeCtx("POST", "/bad"),
    async () => new Response("bad", { status: 400 }),
  );
  expect(spans[0]!.setAttributesCalls[0]).toMatchObject({
    "http.response.status_code": 400,
    "http.response.outcome": "client_error",
  });
  expect(spans[0]!.ends[0]).toMatchObject({ "http.response.outcome": "client_error" });
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(0);

  await middleware.handle(
    makeCtx("GET", "/down"),
    async () => new Response("down", { status: 503 }),
  );
  expect(spans[1]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/down",
    "http.response.status_code": 503,
    "http.response.outcome": "server_error",
  });
  expect(spans[1]!.ends[0]).toMatchObject({
    "http.response.status_code": 503,
    "http.response.outcome": "server_error",
  });
  expect(counters).toContainEqual({
    name: "http.server.requests",
    value: 1,
    attributes: {
      "http.request.method": "GET",
      "http.route": "/down",
      "http.response.status_code": 503,
      "http.response.outcome": "server_error",
    },
  });
  expect(counters).toContainEqual({
    name: "http.server.errors",
    value: 1,
    attributes: {
      "http.request.method": "GET",
      "http.route": "/down",
      "http.response.status_code": 503,
      "http.response.outcome": "server_error",
    },
  });
});

test("httpTelemetry recognizes 4xx and 5xx HttpError and increments requests on all errors", async () => {
  const { telemetry, spans, counters, histograms } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry);

  // 4xx HttpError (含子类 HttpValidationError)：client_error，不计入 http.server.errors，不调用 recordError
  const validationErr = new HttpValidationError([
    { source: "body", path: ["name"], message: "required" },
  ]);
  await expect(
    middleware.handle(makeCtx("POST", "/users"), async () => {
      throw validationErr;
    }),
  ).rejects.toBe(validationErr);

  expect(spans[0]!.errors).toHaveLength(0);
  expect(spans[0]!.events).toEqual(["setAttributes", "end"]);
  expect(spans[0]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "POST",
    "http.route": "/users",
    "http.response.status_code": 400,
    "http.response.outcome": "client_error",
  });
  expect(counters).toContainEqual({
    name: "http.server.requests",
    value: 1,
    attributes: expect.objectContaining({
      "http.response.status_code": 400,
      "http.response.outcome": "client_error",
    }),
  });
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(0);

  // 5xx HttpError：server_error，记录 recordError 与 setAttributes，同时递增 requests 与 errors
  const gatewayErr = new HttpError(502, "Bad Gateway");
  await expect(
    middleware.handle(makeCtx("GET", "/proxy"), async () => {
      throw gatewayErr;
    }),
  ).rejects.toBe(gatewayErr);

  expect(spans[1]!.errors).toEqual([gatewayErr]);
  expect(spans[1]!.events).toEqual(["recordError", "setAttributes", "end"]);
  expect(spans[1]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/proxy",
    "http.response.status_code": 502,
    "http.response.outcome": "server_error",
  });
  expect(counters).toContainEqual({
    name: "http.server.requests",
    value: 1,
    attributes: expect.objectContaining({
      "http.response.status_code": 502,
      "http.response.outcome": "server_error",
    }),
  });
  expect(counters).toContainEqual({
    name: "http.server.errors",
    value: 1,
    attributes: expect.objectContaining({
      "http.response.status_code": 502,
      "http.response.outcome": "server_error",
    }),
  });

  // 非 HttpError 未知异常：outcome="error"，同时递增 requests 与 errors，保证 errors/requests <= 1
  const unexpected = new Error("boom");
  await expect(
    middleware.handle(makeCtx("GET", "/boom"), async () => {
      throw unexpected;
    }),
  ).rejects.toBe(unexpected);

  expect(spans[2]!.errors).toEqual([unexpected]);
  expect(spans[2]!.events).toEqual(["recordError", "setAttributes", "end"]);
  expect(spans[2]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/boom",
    "http.response.outcome": "error",
  });
  expect(spans[2]!.ends[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/boom",
    "http.response.outcome": "error",
  });
  const totalRequests = counters.filter((c) => c.name === "http.server.requests").length;
  const totalErrors = counters.filter((c) => c.name === "http.server.errors").length;
  expect(totalRequests).toBe(3);
  expect(totalErrors).toBe(2);
  expect(histograms).toHaveLength(3);
});

test("httpTelemetry normalizes missing route to <unmatched> and supports custom spanName", async () => {
  const { telemetry, spans } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry, { spanName: "custom.http.span" });

  await middleware.handle(
    makeCtx("GET", undefined),
    async () => new Response("missing", { status: 404 }),
  );
  await middleware.handle(makeCtx("HEAD", ""), async () => new Response(null, { status: 204 }));

  expect(spans[0]).toMatchObject({
    name: "custom.http.span",
    attributes: { "http.request.method": "GET", "http.route": "<unmatched>" },
  });
  expect(spans[1]).toMatchObject({
    name: "custom.http.span",
    attributes: { "http.request.method": "HEAD", "http.route": "<unmatched>" },
  });
});

test("httpTelemetry supports ignore option and isolates throwing ignore predicates", async () => {
  const { telemetry, spans, counters, histograms } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry, {
    ignore: (ctx) => {
      if (ctx.route?.path === "/broken-predicate") {
        throw new Error("predicate failure");
      }
      return ctx.route?.path === "/health";
    },
  });

  const healthRes = await middleware.handle(
    makeCtx("GET", "/health"),
    async () => new Response("ok"),
  );
  expect(healthRes.status).toBe(200);
  expect(spans).toHaveLength(0);
  expect(counters).toHaveLength(0);
  expect(histograms).toHaveLength(0);

  // ignore 返回 false 时正常记录
  await middleware.handle(makeCtx("GET", "/api"), async () => new Response("ok"));
  expect(spans).toHaveLength(1);

  // ignore 抛错时安全降级为不忽略，照常记录且不影响请求
  const res = await middleware.handle(
    makeCtx("GET", "/broken-predicate"),
    async () => new Response("ok"),
  );
  expect(res.status).toBe(200);
  expect(spans).toHaveLength(2);
});

test("httpTelemetry ends span once on ctx.signal timeout/abort and cleans up listener on normal completion", async () => {
  const { telemetry, spans, counters, histograms } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry);

  // 1. next() 挂起且以 HttpError(504) 超时中止
  const timeoutCtrl = new AbortController();
  const timeoutError = new HttpError(504, "Request timed out");
  let resolveHung1!: (value: Response) => void;
  const hung1 = middleware.handle(
    makeCtx("GET", "/slow-504", timeoutCtrl.signal),
    () =>
      new Promise<Response>((resolve) => {
        resolveHung1 = resolve;
      }),
  );
  timeoutCtrl.abort(timeoutError);

  expect(spans[0]!.ends).toHaveLength(1);
  expect(spans[0]!.errors).toEqual([timeoutError]);
  expect(spans[0]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/slow-504",
    "http.response.status_code": 504,
    "http.response.outcome": "timeout",
  });
  expect(counters).toContainEqual({
    name: "http.server.requests",
    value: 1,
    attributes: expect.objectContaining({
      "http.response.outcome": "timeout",
      "http.response.status_code": 504,
    }),
  });
  expect(counters).toContainEqual({
    name: "http.server.errors",
    value: 1,
    attributes: expect.objectContaining({
      "http.response.outcome": "timeout",
      "http.response.status_code": 504,
    }),
  });

  // 滞后结算不会重复 end() 或重复上报指标
  resolveHung1(new Response("late", { status: 200 }));
  expect((await hung1).status).toBe(200);
  expect(spans[0]!.ends).toHaveLength(1);
  expect(histograms).toHaveLength(1);

  // 2. Web 标准 TimeoutError 中止（非 HttpError）
  const domTimeoutCtrl = new AbortController();
  let rejectHung2!: (reason: unknown) => void;
  const hung2 = middleware.handle(
    makeCtx("GET", "/slow-dom", domTimeoutCtrl.signal),
    () =>
      new Promise<Response>((_, reject) => {
        rejectHung2 = reject;
      }),
  );
  const domTimeout = new DOMException("signal timed out", "TimeoutError");
  domTimeoutCtrl.abort(domTimeout);

  expect(spans[1]!.ends).toHaveLength(1);
  expect(spans[1]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/slow-dom",
    "http.response.outcome": "timeout",
  });
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(2);
  rejectHung2(domTimeout);
  await expect(hung2).rejects.toBe(domTimeout);
  expect(spans[1]!.ends).toHaveLength(1);

  // 3. 客户端普通中止：outcome="aborted"，记录 requests，不计入 server errors
  const abortCtrl = new AbortController();
  const clientDisconnect = new Error("client disconnected");
  void middleware.handle(
    makeCtx("GET", "/stream", abortCtrl.signal),
    () => new Promise<Response>(() => {}),
  );
  abortCtrl.abort(clientDisconnect);

  expect(spans[2]!.ends).toHaveLength(1);
  expect(spans[2]!.errors).toEqual([clientDisconnect]);
  expect(spans[2]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/stream",
    "http.response.outcome": "aborted",
  });
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(2);

  // 4. 正常完成时清理 abort 监听器，后续信号中止不影响已结束的 Span
  const normalCtrl = new AbortController();
  await middleware.handle(makeCtx("GET", "/ok", normalCtrl.signal), async () => new Response("ok"));
  const countsBeforeLateAbort = counters.length;
  normalCtrl.abort(new Error("late abort"));
  expect(spans[3]!.ends).toHaveLength(1);
  expect(counters).toHaveLength(countsBeforeLateAbort);
});

test("httpTelemetry records counters even when startSpan throws and works with minimal spans", async () => {
  const counters: CounterRecord[] = [];
  const histograms: HistogramRecord[] = [];
  const throwingStartSpan: Telemetry = {
    startSpan() {
      throw new Error("tracer unavailable");
    },
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };

  const mw1 = httpTelemetry(throwingStartSpan);
  const res = await mw1.handle(
    makeCtx("GET", "/metrics-still-work"),
    async () => new Response("ok"),
  );
  expect(res.status).toBe(200);
  expect(counters).toHaveLength(1);
  expect(histograms).toHaveLength(1);

  // 仅实现 end() 的最小 Span（缺少 setAttributes 与 recordError）
  const ends: Array<TelemetryAttributes | undefined> = [];
  const mw2 = httpTelemetry({
    startSpan() {
      return {
        end(attrs) {
          ends.push(attrs);
        },
      };
    },
  });
  await mw2.handle(makeCtx("GET", "/min-ok"), async () => new Response("ok"));
  await expect(
    mw2.handle(makeCtx("GET", "/min-err"), async () => {
      throw new Error("fail");
    }),
  ).rejects.toThrow("fail");
  expect(ends).toHaveLength(2);
  expect(ends[0]).toMatchObject({ "http.response.outcome": "success" });
  expect(ends[1]).toMatchObject({ "http.response.outcome": "error" });
});

test("httpTelemetry isolates sync throws and async rejections from all adapter methods", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // 同步抛错适配器
    const syncBroken: Telemetry = {
      startSpan() {
        return {
          setAttributes() {
            throw new Error("adapter");
          },
          recordError() {
            throw new Error("adapter");
          },
          end() {
            throw new Error("adapter");
          },
        };
      },
      counter() {
        throw new Error("adapter");
      },
      histogram() {
        throw new Error("adapter");
      },
    };
    const syncMw = httpTelemetry(syncBroken);
    expect((await syncMw.handle(makeCtx("GET", "/"), async () => new Response("ok"))).status).toBe(
      200,
    );
    const failure = new Error("boom");
    await expect(
      syncMw.handle(makeCtx("GET", "/"), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    // 异步拒绝适配器
    const asyncBroken: Telemetry = {
      startSpan() {
        return {
          setAttributes: (() =>
            Promise.reject(new Error("async setAttributes"))) as TelemetrySpan["setAttributes"],
          recordError: (() =>
            Promise.reject(new Error("async recordError"))) as TelemetrySpan["recordError"],
          end: (() => Promise.reject(new Error("async end"))) as TelemetrySpan["end"],
        };
      },
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    };
    const asyncMw = httpTelemetry(asyncBroken);
    expect(
      (await asyncMw.handle(makeCtx("GET", "/async-ok"), async () => new Response("ok"))).status,
    ).toBe(200);
    await expect(
      asyncMw.handle(makeCtx("GET", "/async-err"), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("httpTelemetry propagates context via optional withSpan and isolates buggy withSpan adapters", async () => {
  const als = new AsyncLocalStorage<string>();
  const seen: Array<string | undefined> = [];

  // 正常上下文透传（模拟 OpenTelemetry context.with）
  const mw = httpTelemetry({
    startSpan(_name) {
      return { end() {} } as TelemetrySpan & { readonly label?: string };
    },
    withSpan(_span, run) {
      return als.run("trace-123", run);
    },
  });
  await mw.handle(makeCtx("GET", "/ctx"), async () => {
    await Bun.sleep(1);
    seen.push(als.getStore());
    return new Response("ok");
  });
  expect(seen).toEqual(["trace-123"]);

  // withSpan 在调用 run 前抛错：回退直接执行 next()
  const mwThrowBefore = httpTelemetry({
    startSpan: () => ({ end() {} }),
    withSpan() {
      throw new Error("withSpan pre-throw");
    },
  });
  expect(
    (await mwThrowBefore.handle(makeCtx("GET", "/pre"), async () => new Response("ok"))).status,
  ).toBe(200);

  // withSpan 忘记调用 run：回退直接执行 next()
  const mwForgetRun = httpTelemetry({
    startSpan: () => ({ end() {} }),
    withSpan() {
      return undefined as never;
    },
  });
  expect(
    (await mwForgetRun.handle(makeCtx("GET", "/forget"), async () => new Response("ok"))).status,
  ).toBe(200);

  // withSpan 调用 run 后再同步抛错：保留已捕获的 next() Promise，隔离适配器抛错
  const mwThrowAfter = httpTelemetry({
    startSpan: () => ({ end() {} }),
    withSpan(_span, run) {
      void run();
      throw new Error("withSpan post-throw");
    },
  });
  expect(
    (await mwThrowAfter.handle(makeCtx("GET", "/post"), async () => new Response("ok"))).status,
  ).toBe(200);

  // withSpan 返回一个独立 rejected Promise（async wrapper 失败）：静默隔离且不触发 unhandledRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const mwAsyncPostFail = httpTelemetry({
      startSpan: () => ({ end() {} }),
      withSpan(_span, run) {
        const result = run();
        return Promise.resolve(result).then(() => {
          throw new Error("async withSpan cleanup failed");
        }) as never;
      },
    });
    expect(
      (await mwAsyncPostFail.handle(makeCtx("GET", "/async-post"), async () => new Response("ok")))
        .status,
    ).toBe(200);
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // next() 同步抛错时业务异常原样透传
  const syncBusinessError = new Error("sync next error");
  const mwSyncNextError = httpTelemetry({
    startSpan: () => ({ end() {} }),
    withSpan(_span, run) {
      return run();
    },
  });
  await expect(
    mwSyncNextError.handle(makeCtx("GET", "/sync-throw"), () => {
      throw syncBusinessError;
    }),
  ).rejects.toBe(syncBusinessError);
});

test("httpTelemetry works without any optional telemetry method", async () => {
  const middleware = httpTelemetry({});
  expect(
    (await middleware.handle(makeCtx("GET", "/"), async () => new Response("ok"))).status,
  ).toBe(200);
});

test("httpTelemetry handles pre-aborted signal and 408 timeout reason cleanly", async () => {
  const { telemetry, spans } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry);

  // 进入 handle 时 signal 已提前中止：由正常结算路径结束 Span，不重复监听
  const preAborted = new AbortController();
  preAborted.abort(new Error("already aborted"));
  await middleware.handle(
    makeCtx("GET", "/pre-aborted", preAborted.signal),
    async () => new Response("ok"),
  );
  expect(spans[0]!.ends).toHaveLength(1);
  expect(spans[0]!.ends[0]).toMatchObject({ "http.response.outcome": "success" });

  // HttpError(408) 也归类为 timeout
  const ctrl408 = new AbortController();
  void middleware.handle(
    makeCtx("POST", "/upload", ctrl408.signal),
    () => new Promise<Response>(() => {}),
  );
  ctrl408.abort(new HttpError(408, "Request Timeout"));
  expect(spans[1]!.setAttributesCalls[0]).toMatchObject({
    "http.response.status_code": 408,
    "http.response.outcome": "timeout",
  });
});

test("httpTelemetry wires cleanly into @sunxjs/http HttpModule and aligns with ErrorFilter semantics", async () => {
  const { telemetry, spans, counters } = recordingTelemetry();

  class DemoController {
    static readonly inject = [] as const;
    health() {
      return { ok: true };
    }
  }
  defineController({
    path: "/",
    routes: [{ method: "GET", path: "/health", handler: "health" }],
  })(DemoController);

  const TELEMETRY_MW = "test:http-telemetry";
  const middleware = httpTelemetry(telemetry, {
    ignore: (ctx) => ctx.route?.path === "/health",
  });
  const feature = defineModule({
    name: "HttpTelemetryIntegrationFeature",
    providers: [DemoController, { provide: TELEMETRY_MW, useValue: middleware }],
    exports: [TELEMETRY_MW],
  });
  const root = defineModule({
    name: "HttpTelemetryIntegrationRoot",
    imports: [
      feature,
      HttpModule.forRoot({
        modules: [feature],
        middleware: [{ middleware: TELEMETRY_MW, module: feature }],
        server: { port: 0 },
      }),
    ],
  });

  // 验证模块图与依赖注入装配（无需绑定网络套接字）
  const app = await HttpFactory.create(root, {
    logger: createLogger({ level: "silent" }),
  });
  try {
    expect(app.get(TELEMETRY_MW)).toBe(middleware);
  } finally {
    await app.close();
  }

  // 验证与 @sunxjs/http ErrorFilter 的错误状态映射一致
  const filter = new ErrorFilter(createLogger({ level: "silent" }));
  const filterCtx = {
    method: "GET",
    path: "/items/42",
    route: { path: "/items/:id", controller: "DemoController", handler: "get" },
  } as unknown as HttpContext;

  const notFound = new HttpError(404, "Not found");
  const notFoundRes = await filter.handleError(notFound, filterCtx);
  await expect(
    middleware.handle(filterCtx, async () => {
      throw notFound;
    }),
  ).rejects.toBe(notFound);
  expect(spans[0]!.setAttributesCalls[0]?.["http.response.status_code"]).toBe(notFoundRes.status);
  expect(spans[0]!.setAttributesCalls[0]?.["http.response.outcome"]).toBe("client_error");

  const internal = new HttpError(503, "Unavailable");
  const internalRes = await filter.handleError(internal, filterCtx);
  await expect(
    middleware.handle(filterCtx, async () => {
      throw internal;
    }),
  ).rejects.toBe(internal);
  expect(spans[1]!.setAttributesCalls[0]?.["http.response.status_code"]).toBe(internalRes.status);
  expect(spans[1]!.setAttributesCalls[0]?.["http.response.outcome"]).toBe("server_error");

  expect(counters.filter((c) => c.name === "http.server.requests")).toHaveLength(2);
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(1);
});

// Type-level guard: HttpNext remains compatible with the middleware signature.
const next: HttpNext = async () => new Response("ok");
void next;

test("httpTelemetry extracts upstream W3C trace context from ctx.headers and isolates extractContext failures", async () => {
  const { telemetry: baseTelemetry, spans } = recordingTelemetry();
  const seenHeaders: Headers[] = [];
  const extractedToken = {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
  };

  const telemetry: Telemetry = {
    ...baseTelemetry,
    extractContext(headers) {
      seenHeaders.push(headers);
      return headers.has("traceparent") ? extractedToken : undefined;
    },
  };
  const middleware = httpTelemetry(telemetry);

  // 1. 携带 W3C traceparent 时透传 parentContext 与 kind: "server"
  const headers = new Headers({
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  });
  await middleware.handle(
    { method: "GET", route: { path: "/orders/:id" }, headers } as unknown as HttpContext,
    async () => new Response("ok"),
  );
  expect(seenHeaders).toEqual([headers]);
  expect(spans[0]!.options).toEqual({
    parentContext: extractedToken,
    kind: "server",
  });

  // 2. extractContext 返回 undefined 时仅传递 kind: "server"
  await middleware.handle(
    { method: "GET", route: { path: "/orders" }, headers: new Headers() } as unknown as HttpContext,
    async () => new Response("ok"),
  );
  expect(spans[1]!.options).toEqual({ kind: "server" });

  // 3. 精简 Mock 缺少 headers 时跳过 extractContext
  const seenBeforeMissing = seenHeaders.length;
  await middleware.handle(makeCtx("GET", "/no-headers"), async () => new Response("ok"));
  expect(seenHeaders).toHaveLength(seenBeforeMissing);
  expect(spans[2]!.options).toEqual({ kind: "server" });

  // 4. extractContext 同步抛错或返回 rejected Promise 均被安全隔离，不影响请求与 Span
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const syncThrowMw = httpTelemetry({
      ...baseTelemetry,
      extractContext() {
        throw new Error("corrupt header");
      },
    });
    expect(
      (
        await syncThrowMw.handle(
          { method: "GET", route: { path: "/safe" }, headers } as unknown as HttpContext,
          async () => new Response("ok"),
        )
      ).status,
    ).toBe(200);
    expect(spans[3]!.options).toEqual({ kind: "server" });

    const asyncRejectMw = httpTelemetry({
      ...baseTelemetry,
      extractContext: (() =>
        Promise.reject(new Error("async extract failure"))) as Telemetry["extractContext"],
    });
    expect(
      (
        await asyncRejectMw.handle(
          { method: "GET", route: { path: "/safe-async" }, headers } as unknown as HttpContext,
          async () => new Response("ok"),
        )
      ).status,
    ).toBe(200);

    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("httpTelemetry prefers passive ctx.onAbort without eagerly accessing ctx.signal", async () => {
  const { telemetry, spans, counters } = recordingTelemetry();
  const middleware = httpTelemetry(telemetry);

  let signalAccessed = false;
  let capturedListener: ((reason?: unknown) => void) | undefined;
  let unsubscribedCount = 0;

  const makePassiveCtx = (method: string, path: string): HttpContext =>
    ({
      method,
      route: { path },
      get signal(): AbortSignal {
        signalAccessed = true;
        throw new Error("ctx.signal must not be accessed when ctx.onAbort is present");
      },
      onAbort(listener: (reason?: unknown) => void): () => void {
        capturedListener = listener;
        return () => {
          unsubscribedCount++;
        };
      },
    }) as unknown as HttpContext;

  // 1. 正常完成：仅订阅并退订 onAbort，绝不触发 ctx.signal getter
  const res = await middleware.handle(
    makePassiveCtx("GET", "/fast"),
    async () => new Response("ok"),
  );
  expect(res.status).toBe(200);
  expect(signalAccessed).toBe(false);
  expect(unsubscribedCount).toBe(1);
  expect(spans[0]!.ends).toHaveLength(1);

  // 2. 通过 passive onAbort 触发 504 超时：准确记录 timeout 与服务端错误，绝不访问 ctx.signal
  let resolveHung!: (response: Response) => void;
  const pending = middleware.handle(
    makePassiveCtx("GET", "/slow"),
    () =>
      new Promise<Response>((resolve) => {
        resolveHung = resolve;
      }),
  );
  const timeoutError = new HttpError(504, "Request timed out");
  capturedListener!(timeoutError);
  expect(signalAccessed).toBe(false);
  expect(spans[1]!.ends).toHaveLength(1);
  expect(spans[1]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/slow",
    "http.response.status_code": 504,
    "http.response.outcome": "timeout",
  });
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(1);

  // 后续滞后结算触发退订且不会重复结算 Span
  resolveHung(new Response("late"));
  await pending;
  expect(unsubscribedCount).toBe(2);
  expect(spans[1]!.ends).toHaveLength(1);

  // 3. 通过 passive onAbort 触发客户端普通中止：记为 aborted 且不计入 server errors
  void middleware.handle(
    makePassiveCtx("GET", "/client-cancel"),
    () => new Promise<Response>(() => {}),
  );
  capturedListener!(new Error("client closed"));
  expect(signalAccessed).toBe(false);
  expect(spans[2]!.setAttributesCalls[0]).toEqual({
    "http.request.method": "GET",
    "http.route": "/client-cancel",
    "http.response.outcome": "aborted",
  });
  expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(1);
});

test("httpTelemetry integrates end-to-end with HttpFactory + app.use + app.inject for ErrorFilter 422 and unmatched 404", async () => {
  const { telemetry: baseTelemetry, spans, counters, histograms } = recordingTelemetry();
  const extractedTraceIds: string[] = [];
  const telemetry: Telemetry = {
    ...baseTelemetry,
    extractContext(headers) {
      const traceparent = headers.get("traceparent");
      if (!traceparent) return undefined;
      extractedTraceIds.push(traceparent);
      return { traceparent };
    },
  };

  class DomainUnprocessableError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "DomainUnprocessableError";
    }
  }

  class AppErrorFilter extends ErrorFilter {
    static readonly inject = [] as const;
    constructor() {
      super(createLogger({ level: "silent" }));
    }
    override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
      if (error instanceof DomainUnprocessableError) {
        return ctx.json({ error: error.message }, { status: 422 });
      }
      return super.handleError(error, ctx);
    }
  }

  class OrdersController {
    static readonly inject = [] as const;
    getUser(ctx: HttpContext<{ id: string }>) {
      return { id: ctx.params.id };
    }
    createOrder() {
      throw new DomainUnprocessableError("insufficient balance");
    }
    crash() {
      throw new Error("unexpected database failure");
    }
  }

  defineController({
    path: "/",
    routes: [
      { method: "GET", path: "/users/:id", handler: "getUser" },
      { method: "POST", path: "/orders", handler: "createOrder" },
      { method: "GET", path: "/crash", handler: "crash" },
    ],
  })(OrdersController);

  const feature = defineModule({
    name: "OrdersIntegrationFeature",
    providers: [OrdersController, AppErrorFilter],
  });
  const root = defineModule({
    name: "OrdersIntegrationRoot",
    imports: [
      feature,
      HttpModule.forRoot({
        modules: [feature],
        onError: AppErrorFilter,
        server: { port: 0 },
      }),
    ],
  });

  const app = await HttpFactory.create(root, {
    logger: createLogger({ level: "silent" }),
  });
  app.use(httpTelemetry(telemetry));

  try {
    // 1. 携带 W3C traceparent 的正常路由请求
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const okRes = await app.inject({
      method: "GET",
      path: "/users/42",
      headers: { traceparent },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ id: "42" });
    expect(extractedTraceIds).toEqual([traceparent]);
    expect(spans[0]!.options).toEqual({
      parentContext: { traceparent },
      kind: "server",
    });
    expect(spans[0]!.setAttributesCalls[0]).toEqual({
      "http.request.method": "GET",
      "http.route": "/users/:id",
      "http.response.status_code": 200,
      "http.response.outcome": "success",
    });

    // 2. ErrorFilter 将领域异常映射为 422：因 ErrorFilter 位于中间件内层，httpTelemetry 准确归类为 client_error（而非 server_error）
    const unprocessableRes = await app.inject({
      method: "POST",
      path: "/orders",
    });
    expect(unprocessableRes.status).toBe(422);
    expect(await unprocessableRes.json()).toEqual({ error: "insufficient balance" });
    expect(spans[1]!.setAttributesCalls[0]).toEqual({
      "http.request.method": "POST",
      "http.route": "/orders",
      "http.response.status_code": 422,
      "http.response.outcome": "client_error",
    });
    expect(spans[1]!.errors).toHaveLength(0);
    expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(0);

    // 3. 未匹配路由 404：经过 unmatched 管线，低基数归类为 <unmatched> 且归类为 client_error
    const notFoundRes = await app.inject("/unknown/path/12345");
    expect(notFoundRes.status).toBe(404);
    expect(spans[2]!.setAttributesCalls[0]).toEqual({
      "http.request.method": "GET",
      "http.route": "<unmatched>",
      "http.response.status_code": 404,
      "http.response.outcome": "client_error",
    });
    expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(0);

    // 4. 未处理异常映射为 500：准确归类为 server_error 并递增 http.server.errors
    const crashRes = await app.inject("/crash");
    expect(crashRes.status).toBe(500);
    expect(spans[3]!.setAttributesCalls[0]).toEqual({
      "http.request.method": "GET",
      "http.route": "/crash",
      "http.response.status_code": 500,
      "http.response.outcome": "server_error",
    });
    expect(counters.filter((c) => c.name === "http.server.requests")).toHaveLength(4);
    expect(counters.filter((c) => c.name === "http.server.errors")).toHaveLength(1);
    expect(histograms.filter((h) => h.name === "http.server.duration")).toHaveLength(4);
  } finally {
    await app.close();
  }
});
