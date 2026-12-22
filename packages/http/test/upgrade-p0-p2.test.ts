import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, test } from "bun:test";
import type { BunRequest, ServerWebSocket } from "bun";
import { createLogger, defineModule, type ModuleRef } from "@sunxjs/core";
import { z } from "zod";
import {
  BadRequestError,
  ConflictError,
  Controller,
  CookieJar,
  createStateKey,
  defineController,
  ErrorFilter,
  ForbiddenError,
  Get,
  html,
  HttpDefinitionError,
  HttpError,
  HttpFactory,
  HttpModule,
  HttpServer,
  InternalServerError,
  json,
  noContent,
  NotFoundError,
  Post,
  ServiceUnavailableError,
  Sse,
  SseStream,
  text,
  TooManyRequestsError,
  UnauthorizedError,
  UnprocessableEntityError,
  Middleware,
  type HttpApp,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type RouteContext,
  type RouteInfo,
  type SseEvent,
  type TrustedProxiesOption,
} from "../index.ts";
import { RequestContext } from "../src/context/index.ts";
import { RequestTracker } from "../src/server/index.ts";
import { createSocketRuntime, type GatewaySocketData } from "../src/ws/index.ts";
import { localMetadata } from "./support.ts";

const apps: HttpApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

function fakeRoute(overrides: Partial<RouteInfo> = {}): RouteInfo {
  return Object.freeze({
    method: "GET",
    path: "/unit",
    controller: "UnitController",
    handler: "unit",
    module: "UnitModule",
    metadata: new Map(),
    sse: false,
    ...overrides,
  });
}

function fakeModuleRef(): ModuleRef {
  return {
    name: "UnitModule",
    get() {
      throw new Error("not implemented");
    },
    resolve() {
      return Promise.reject(new Error("not implemented"));
    },
    createScope(kind = "request") {
      return {
        id: 1,
        kind,
        resolve: () => Promise.reject(new Error("not implemented")),
        dispose: async () => {},
        [Symbol.asyncDispose]: async () => {},
      };
    },
  };
}

// ---------------------------------------------------------------------------
// P0.1: ErrorFilter 在中间件链最内层执行（保留 AsyncLocalStorage、真实状态码与外层响应头）
// ---------------------------------------------------------------------------

test("P0.1 ErrorFilter executes inside outer middleware ALS/span and flows error responses outward", async () => {
  const als = new AsyncLocalStorage<{ readonly requestId: string }>();
  const observedStatuses: number[] = [];
  const loggedTraceIds: Array<string | undefined> = [];

  class DomainBoom extends Error {}

  class TracingErrorFilter extends ErrorFilter {
    static readonly inject = [] as const;
    override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
      loggedTraceIds.push(als.getStore()?.requestId);
      if (error instanceof DomainBoom) {
        return ctx.json({ domain: error.message }, { status: 422 });
      }
      return super.handleError(error, ctx);
    }
  }
  localMetadata(TracingErrorFilter);

  const traceMiddleware: HttpMiddleware = {
    async handle(ctx, next) {
      const requestId = ctx.headers.get("x-request-id") ?? "req-auto";
      return als.run({ requestId }, async () => {
        const response = await next();
        observedStatuses.push(response.status);
        response.headers.set("x-request-id", requestId);
        return response;
      });
    },
  };

  @Controller("/p01")
  class P01Controller {
    @Get("/domain")
    domain() {
      throw new DomainBoom("invalid state");
    }

    @Get("/boom")
    boom() {
      throw new Error("unexpected boom");
    }

    @Post("/validated", { body: z.object({ count: z.number().int().positive() }) })
    validated(ctx: RouteContext<{ body: z.ZodObject<{ count: z.ZodNumber }> }>) {
      return ctx.body;
    }
  }
  localMetadata(P01Controller);

  const outerHeaders: HttpMiddleware = {
    async handle(_ctx, next) {
      const response = await next();
      response.headers.set("access-control-allow-origin", "*");
      response.headers.set("x-content-type-options", "nosniff");
      response.headers.set("x-frame-options", "DENY");
      return response;
    },
  };

  const feature = defineModule({ name: "P01", providers: [TracingErrorFilter, P01Controller] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [traceMiddleware, outerHeaders],
          onError: TracingErrorFilter,
        }),
      ],
    }),
  );
  apps.push(app);

  // 1. 自定义 ErrorFilter 映射为 422：外层中间件观察到真实 422、补齐 x-request-id/CORS/安全头、ALS 有效。
  const domainRes = await app.inject({
    path: "/p01/domain",
    headers: { "x-request-id": "req-422", origin: "https://web.example.com" },
  });
  expect(domainRes.status).toBe(422);
  expect(await domainRes.json()).toEqual({ domain: "invalid state" });
  expect(domainRes.headers.get("x-request-id")).toBe("req-422");
  expect(domainRes.headers.get("access-control-allow-origin")).toBe("*");
  expect(domainRes.headers.get("x-content-type-options")).toBe("nosniff");

  // 2. 输入校验失败 400 同样流经外层中间件并处于 ALS 上下文内。
  const validationRes = await app.inject({
    method: "POST",
    path: "/p01/validated",
    headers: { "x-request-id": "req-400" },
    json: { count: -1 },
  });
  expect(validationRes.status).toBe(400);
  expect(validationRes.headers.get("x-request-id")).toBe("req-400");
  expect(validationRes.headers.get("x-frame-options")).toBe("DENY");

  // 3. 未捕获异常 500 同样保留 ALS 与外层响应头。
  const boomRes = await app.inject({
    path: "/p01/boom",
    headers: { "x-request-id": "req-500" },
  });
  expect(boomRes.status).toBe(500);
  expect(boomRes.headers.get("x-request-id")).toBe("req-500");

  expect(observedStatuses).toEqual([422, 400, 500]);
  expect(loggedTraceIds).toEqual(["req-422", "req-400", "req-500"]);
});

test("P0.1 outer safety catch still maps errors thrown directly by middleware", async () => {
  @Controller("/mw-err")
  class MwErrController {
    @Get("/")
    ok() {
      return { ok: true };
    }
  }
  localMetadata(MwErrController);

  const feature = defineModule({ name: "MwErr", providers: [MwErrController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [
            async () => {
              throw new UnauthorizedError("token expired");
            },
          ],
        }),
      ],
    }),
  );
  apps.push(app);

  const res = await app.inject("/mw-err");
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ statusCode: 401, message: "token expired" });
});

// ---------------------------------------------------------------------------
// P0.2: 未匹配请求（404 与 OPTIONS 预检）走全局中间件与 ErrorFilter
// ---------------------------------------------------------------------------

test("P0.2 unmatched requests traverse globalMiddleware and custom ErrorFilter, enabling CORS preflight and formatted 404", async () => {
  const seenUnmatched: Array<{
    routePath: string;
    ctxPath: string;
    method: string;
    status: number;
  }> = [];

  class Custom404Filter extends ErrorFilter {
    static readonly inject = [] as const;
    override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
      if (error instanceof HttpError && error.status === 404) {
        return ctx.json(
          { notFound: true, path: ctx.path, routePath: ctx.route.path },
          { status: 404 },
        );
      }
      return super.handleError(error, ctx);
    }
  }
  localMetadata(Custom404Filter);

  @Controller("/api")
  class ApiController {
    @Get("/ok")
    ok() {
      return { ok: true };
    }
  }
  localMetadata(ApiController);

  const feature = defineModule({ name: "P02", providers: [Custom404Filter, ApiController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          onError: Custom404Filter,
          middleware: [
            async (ctx, next) => {
              const response = await next();
              seenUnmatched.push({
                routePath: ctx.route.path,
                ctxPath: ctx.path,
                method: ctx.method,
                status: response.status,
              });
              response.headers.set("x-global", "yes");
              return response;
            },
            async (ctx, next) => {
              const origin = ctx.headers.get("origin");
              if (ctx.method === "OPTIONS" && origin === "https://client.test") {
                return new Response(null, {
                  status: 204,
                  headers: {
                    "access-control-allow-origin": "https://client.test",
                    "access-control-allow-methods": "GET, POST",
                    "access-control-allow-headers":
                      ctx.headers.get("access-control-request-headers") ?? "",
                  },
                });
              }
              const res = await next();
              if (origin === "https://client.test") {
                res.headers.set("access-control-allow-origin", "https://client.test");
              }
              return res;
            },
          ],
        }),
      ],
    }),
  );
  apps.push(app);

  // OPTIONS 预检被全局 cors() 拦截返回 204，不触发 404。
  const preflight = await app.inject({
    method: "OPTIONS",
    path: "/api/ok",
    headers: {
      origin: "https://client.test",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://client.test");
  expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, POST");
  expect(preflight.headers.get("access-control-allow-headers")).toBe("authorization, content-type");
  expect(preflight.headers.get("x-global")).toBe("yes");

  // 404 未匹配请求走全局中间件与自定义 ErrorFilter，route.path 为 ""（便于指标归类为 <unmatched>）。
  const missing = await app.inject({
    path: "/does/not/exist?q=1",
    headers: { origin: "https://client.test" },
  });
  expect(missing.status).toBe(404);
  expect(missing.headers.get("x-global")).toBe("yes");
  expect(missing.headers.get("access-control-allow-origin")).toBe("https://client.test");
  expect(await missing.json()).toEqual({ notFound: true, path: "/does/not/exist", routePath: "" });
  expect(seenUnmatched).toEqual([
    { routePath: "", ctxPath: "/api/ok", method: "OPTIONS", status: 204 },
    { routePath: "", ctxPath: "/does/not/exist", method: "GET", status: 404 },
  ]);
});

test("P0.2 unmatched fast path returns direct 404 JSON when no global middleware or custom onError is configured", async () => {
  const app = await HttpFactory.create(
    defineModule({
      name: "Fast404Root",
      imports: [HttpModule.forRoot()],
    }),
  );
  apps.push(app);

  const res = await app.inject("/nope");
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ statusCode: 404, message: "Not Found" });
});

// ---------------------------------------------------------------------------
// P0.3: SseStream.from() 单槽位取消无泄漏与复用空心跳帧
// ---------------------------------------------------------------------------

test("P0.3 SseStream.from handles high-frequency events, sync close inside next(), and shared heartbeat frames", async () => {
  async function* manyEvents(): AsyncIterable<SseEvent> {
    for (let i = 0; i < 500; i++) {
      yield { id: String(i), data: i };
    }
  }
  const highFreq = SseStream.from(manyEvents(), { heartbeatMs: 0 });
  const body = await highFreq.toResponse().text();
  expect(body).toContain("id: 0\ndata: 0\n\n");
  expect(body).toContain("id: 499\ndata: 499\n\n");
  expect(highFreq.lastEventId).toBe("499");
  expect(highFreq.closed).toBe(true);

  // 同步在 iterator.next() 内关闭流 + 延迟拒绝 nextPromise 不能产生未处理拒绝。
  let returned = false;
  const syncClosingIterable: AsyncIterable<SseEvent> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          streamRef.close();
          return Promise.reject(new Error("late rejection after close"));
        },
        return() {
          returned = true;
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
  const streamRef: SseStream = SseStream.from(syncClosingIterable, { heartbeatMs: 0 });
  await Bun.sleep(15);
  expect(streamRef.closed).toBe(true);
  expect(returned).toBe(true);

  // 多次空注释心跳共用常量帧，输出内容严格完整。
  const hb = new SseStream({ heartbeatMs: 0 });
  hb.comment();
  hb.comment();
  hb.close();
  const hbText = await hb.toResponse().text();
  expect(hbText).toBe(": \n\n: \n\n: \n\n");
});

// ---------------------------------------------------------------------------
// P0.5: ctx.ip 与 trustedProxies（全部模式） + HttpServer.publish() 未监听返回 0
// ---------------------------------------------------------------------------

test("P0.5 ctx.ip respects all trustedProxies configurations and HttpServer.publish returns 0 when idle", async () => {
  @Controller("/ip")
  class IpController {
    @Get("/")
    read(ctx: HttpContext) {
      return { ip: ctx.ip ?? null };
    }
  }
  localMetadata(IpController);

  const runWith = async (
    trustedProxies: TrustedProxiesOption | undefined,
    xff: string | undefined,
    remoteAddress: string,
  ) => {
    const feature = defineModule({ name: "IpMod", providers: [IpController] });
    const app = await HttpFactory.create(
      defineModule({
        name: "Root",
        imports: [feature, HttpModule.forRoot({ server: { trustedProxies } })],
      }),
    );
    apps.push(app);
    expect(app.publish("topic", "hello")).toBe(0);
    const res = await app.inject({
      path: "/ip",
      remoteAddress,
      headers: xff ? { "x-forwarded-for": xff } : undefined,
    });
    return ((await res.json()) as { ip: string | null }).ip;
  };

  // 默认/false/0：忽略 x-forwarded-for，只返回直连地址。
  expect(await runWith(undefined, "203.0.113.9, 10.0.0.1", "10.0.0.2")).toBe("10.0.0.2");
  expect(await runWith(false, "203.0.113.9", "10.0.0.2")).toBe("10.0.0.2");
  expect(await runWith(0, "203.0.113.9", "10.0.0.2")).toBe("10.0.0.2");

  // true：取最左侧 IP；无 XFF 时回退直连地址。
  expect(await runWith(true, "203.0.113.9, 10.0.0.1", "10.0.0.2")).toBe("203.0.113.9");
  expect(await runWith(true, undefined, "10.0.0.2")).toBe("10.0.0.2");

  // 跳数模式：1 跳防伪造，2 跳取前两跳之前。
  expect(await runWith(1, "1.1.1.1, 203.0.113.9", "10.0.0.2")).toBe("203.0.113.9");
  expect(await runWith(2, "1.1.1.1, 203.0.113.9", "10.0.0.2")).toBe("1.1.1.1");
  expect(await runWith(5, "1.1.1.1, 203.0.113.9", "10.0.0.2")).toBe("1.1.1.1");

  // 白名单数组：直连在白名单内从右向左跳过可信代理，不在白名单内忽略 XFF。
  expect(await runWith(["10.0.0.1", "10.0.0.2"], "1.2.3.4, 10.0.0.1", "10.0.0.2")).toBe("1.2.3.4");
  expect(await runWith(["10.0.0.1"], "1.2.3.4", "192.168.1.9")).toBe("192.168.1.9");
  expect(await runWith(["10.0.0.1", "10.0.0.2"], "10.0.0.1", "10.0.0.2")).toBe("10.0.0.1");

  // 函数判定与异常隔离。
  expect(
    await runWith((addr) => addr.startsWith("10."), "198.51.100.7, 10.0.0.5", "10.0.0.9"),
  ).toBe("198.51.100.7");
  expect(
    await runWith(
      () => {
        throw new Error("boom");
      },
      "198.51.100.7",
      "10.0.0.9",
    ),
  ).toBe("10.0.0.9");

  // 非法 trustedProxies 在构造期报错。
  const logger = createLogger({ level: "silent" });
  expect(() => new HttpServer({ server: { trustedProxies: -1 } }, {} as never, logger)).toThrow(
    HttpDefinitionError,
  );
  expect(() => new HttpServer({ server: { trustedProxies: [""] } }, {} as never, logger)).toThrow(
    HttpDefinitionError,
  );
  expect(
    () => new HttpServer({ server: { trustedProxies: "127.0.0.1" as never } }, {} as never, logger),
  ).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// P1.1 & P1.2: 混合中间件输入、app.use()、@Middleware、全局 prefix
// ---------------------------------------------------------------------------

test("P1.1 & P1.2 supports direct instances, functions, DI tokens, app.use(), @Middleware without breaking auto-discovery, and global prefix", async () => {
  const order: string[] = [];

  class DiMiddleware implements HttpMiddleware {
    static readonly inject = [] as const;
    async handle(_ctx: HttpContext, next: HttpNext): Promise<Response> {
      order.push("di-global");
      return next();
    }
  }
  localMetadata(DiMiddleware);

  const directInstance: HttpMiddleware = {
    async handle(_ctx, next) {
      order.push("direct-global");
      return next();
    },
  };

  const fnGlobal = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("fn-global");
    return next();
  };

  const classMw1 = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("class-1");
    return next();
  };
  const classMw2 = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("class-2");
    return next();
  };
  const methodMw1 = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("method-1");
    return next();
  };
  const methodMw2 = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("method-2");
    return next();
  };

  @Controller("/items")
  @Middleware(classMw1)
  @Middleware(classMw2)
  class ItemsController {
    @Get("/:id")
    @Middleware(methodMw1)
    @Middleware(methodMw2)
    getItem(ctx: RouteContext<"/:id">) {
      order.push(`handler:${ctx.params.id}`);
      return { id: ctx.params.id, path: ctx.path };
    }

    @Get("/")
    list() {
      order.push("list");
      return ["a", "b"];
    }
  }
  localMetadata(ItemsController);

  const ExplicitMwController = defineController(
    {
      name: "ExplicitMwController",
      path: "/explicit",
      middleware: [
        (_ctx, next) => {
          order.push("explicit-class");
          return next();
        },
      ],
    },
    (r) => {
      r.get(
        "/ping",
        {
          name: "ping",
          middleware: [
            (_ctx, next) => {
              order.push("explicit-method");
              return next();
            },
          ],
        },
        () => {
          order.push("explicit-handler");
          return "pong";
        },
      );
    },
  );

  const feature = defineModule({
    name: "ItemsFeature",
    providers: [DiMiddleware, ItemsController, ExplicitMwController],
  });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          prefix: "api/v1/",
          middleware: [DiMiddleware, directInstance, fnGlobal],
        }),
      ],
    }),
  );
  apps.push(app);

  // 通过 app.use() 动态追加全局中间件（链式返回 app）。
  expect(
    app.use(async (_ctx, next) => {
      order.push("app-use");
      return next();
    }),
  ).toBe(app);

  const res = await app.inject("/api/v1/items/42");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "42", path: "/api/v1/items/:id" });
  expect(order).toEqual([
    "di-global",
    "direct-global",
    "fn-global",
    "app-use",
    "class-1",
    "class-2",
    "method-1",
    "method-2",
    "handler:42",
  ]);

  // 路由编译完成后调用 app.use() 明确拒绝。
  expect(() => app.use(directInstance)).toThrow(HttpDefinitionError);

  order.length = 0;
  const explicitRes = await app.inject("/api/v1/explicit/ping");
  expect(explicitRes.status).toBe(200);
  expect(await explicitRes.text()).toBe("pong");
  expect(order).toEqual([
    "di-global",
    "direct-global",
    "fn-global",
    "app-use",
    "explicit-class",
    "explicit-method",
    "explicit-handler",
  ]);

  // @Middleware 装饰非 class/method 目标报错；非法 middleware 条目报错。
  expect(() => Middleware(directInstance)({} as never, { kind: "field" } as never)).toThrow(
    HttpDefinitionError,
  );
  const badMwApp = await HttpFactory.create(
    defineModule({
      name: "BadMwRoot",
      imports: [HttpModule.forRoot({ middleware: [{} as never] })],
    }),
  );
  apps.push(badMwApp);
  await expect(badMwApp.inject("/")).rejects.toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// P1.3: 快捷 HTTP Error 子类与 ErrorFilter({ includeCode })
// ---------------------------------------------------------------------------

test("P1.3 shorthand HTTP error classes and ErrorFilter includeCode option work cleanly", async () => {
  const cases = [
    [new BadRequestError(), 400, "Bad Request", "BadRequestError", true],
    [new UnauthorizedError("login required"), 401, "login required", "UnauthorizedError", true],
    [new ForbiddenError(), 403, "Forbidden", "ForbiddenError", true],
    [
      new NotFoundError("missing user", { code: "USER_404" }),
      404,
      "missing user",
      "NotFoundError",
      true,
    ],
    [new ConflictError(), 409, "Conflict", "ConflictError", true],
    [
      new UnprocessableEntityError("bad entity"),
      422,
      "bad entity",
      "UnprocessableEntityError",
      true,
    ],
    [new TooManyRequestsError(), 429, "Too Many Requests", "TooManyRequestsError", true],
    [new InternalServerError("db secret"), 500, "db secret", "InternalServerError", false],
    [
      new InternalServerError("visible", { expose: true }),
      500,
      "visible",
      "InternalServerError",
      true,
    ],
    [new ServiceUnavailableError(), 503, "Service Unavailable", "ServiceUnavailableError", true],
  ] as const;

  for (const [error, status, message, name, expose] of cases) {
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(status);
    expect(error.message).toBe(message);
    expect(error.name).toBe(name);
    expect(error.expose).toBe(expose);
  }

  const ctx = { method: "GET", path: "/err", route: fakeRoute() } as HttpContext;
  const defaultFilter = new ErrorFilter();
  const resNoCode = await defaultFilter.handleError(
    new NotFoundError("gone", { code: "E_GONE" }),
    ctx,
  );
  expect(await resNoCode.json()).toEqual({ statusCode: 404, message: "gone" });

  // InternalServerError 默认 expose: false，隐藏内部消息。
  const hiddenRes = await defaultFilter.handleError(new InternalServerError("sql leak"), ctx);
  expect(hiddenRes.status).toBe(500);
  expect(await hiddenRes.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });

  // includeCode: true 仅在 HttpError 显式传入业务 code 时输出 code（支持 options 对象与 (logger, options) 两种构造方式）。
  const codeFilter = new ErrorFilter({ includeCode: true });
  const resWithCode = await codeFilter.handleError(
    new NotFoundError("gone", { code: "E_GONE", details: { id: 1 } }),
    ctx,
  );
  expect(await resWithCode.json()).toEqual({
    statusCode: 404,
    message: "gone",
    code: "E_GONE",
    details: { id: 1 },
  });

  // 未传业务 code 的 HttpError 不输出 code 字段。
  const resWithoutCode = await codeFilter.handleError(new NotFoundError("gone"), ctx);
  expect(await resWithoutCode.json()).toEqual({
    statusCode: 404,
    message: "gone",
  });

  const logger = createLogger({ level: "silent" });
  const loggerCodeFilter = new ErrorFilter(logger, { includeCode: true });
  const unhandledWithCode = await loggerCodeFilter.handleError(new Error("crash"), ctx);
  expect(await unhandledWithCode.json()).toEqual({
    statusCode: 500,
    message: "Internal Server Error",
  });
});

// ---------------------------------------------------------------------------
// P1.4: createStateKey + ctx.get / ctx.set（RequestContext / HandlerInput / SocketContext）
// ---------------------------------------------------------------------------

test("P1.4 createStateKey and ctx.get/set provide typed state without eagerly allocating state Map", async () => {
  const USER_KEY = createStateKey<{ readonly id: string }>("app:user");
  const OTHER_KEY = createStateKey<number>("app:count");
  expect(createStateKey().description).toBe("sunx.http.state");
  expect(USER_KEY.description).toBe("app:user");

  const reqCtx = new RequestContext(
    new Request("http://localhost/s") as unknown as BunRequest,
    fakeRoute(),
    fakeModuleRef(),
  );
  expect(reqCtx.get(USER_KEY)).toBeUndefined();
  reqCtx.set(USER_KEY, { id: "u1" });
  expect(reqCtx.get(USER_KEY)).toEqual({ id: "u1" });
  expect(reqCtx.state.get(USER_KEY)).toEqual({ id: "u1" });

  // 验证通过 HandlerInput 与中间件端到端共享。
  const query = z.object({ n: z.coerce.number() });
  @Controller("/state")
  class StateController {
    @Get("/", { query })
    read(ctx: RouteContext<{ query: typeof query }>) {
      ctx.set(OTHER_KEY, ctx.query.n * 2);
      return { user: ctx.get(USER_KEY), count: ctx.get(OTHER_KEY) };
    }
  }
  localMetadata(StateController);
  const feature = defineModule({ name: "State", providers: [StateController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [
            async (ctx, next) => {
              ctx.set(USER_KEY, { id: "from-mw" });
              return next();
            },
          ],
        }),
      ],
    }),
  );
  apps.push(app);

  const res = await app.inject({ path: "/state", query: { n: 21 } });
  expect(await res.json()).toEqual({ user: { id: "from-mw" }, count: 42 });

  // SocketContext 同样支持 get/set 与只读 data。
  const fakeWs = {
    data: {
      gateway: { name: "G", path: "/g", moduleRef: fakeModuleRef(), moduleName: "M" },
      data: { role: "admin" },
    },
    send() {},
    close() {},
  } as unknown as ServerWebSocket<GatewaySocketData>;
  const wsCtx = createSocketRuntime(fakeWs);
  expect(wsCtx.data).toEqual({ role: "admin" });
  expect(wsCtx.get(OTHER_KEY)).toBeUndefined();
  wsCtx.set(OTHER_KEY, 99);
  expect(wsCtx.get(OTHER_KEY)).toBe(99);
});

// ---------------------------------------------------------------------------
// P1.5: app.inject() / server.fetch() 零端口全功能匹配（静态/:param/*、SSE、body、stopped）
// ---------------------------------------------------------------------------

test("P1.5 app.inject() and server.fetch() match static, :param, wildcard routes and SSE without opening a port", async () => {
  @Controller("/")
  class InjectController {
    @Get("/users/me")
    me() {
      return { route: "static-me" };
    }

    @Get("/users/:id")
    byId(ctx: RouteContext<"/users/:id">) {
      return { id: ctx.params.id, raw: ctx.req.params?.id, tags: ctx.query.getAll("tag") };
    }

    @Get("/files/*")
    files(ctx: RouteContext<"/files/*">) {
      return { wildcard: ctx.params["*"] };
    }

    @Post("/echo")
    async echo(ctx: RouteContext) {
      return { body: await ctx.req.json(), ct: ctx.headers.get("content-type") };
    }

    @Sse("/events")
    async *events(): AsyncIterable<SseEvent> {
      yield { event: "ping", data: { ok: true } };
    }
  }
  localMetadata(InjectController);

  const feature = defineModule({ name: "Inject", providers: [InjectController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot()],
    }),
  );
  apps.push(app);

  // 未调用 listen()：不绑定端口，state 仍为 idle。
  expect(app.server.state).toBe("idle");
  expect(app.server.port).toBeUndefined();

  // 静态路由优先于 :id 参数路由。
  expect(await (await app.inject("/users/me")).json()).toEqual({ route: "static-me" });

  // :param 路由（含 URL 解码与 query 数组）。
  const paramRes = await app.inject({
    url: "/users/ada%20lovelace",
    query: { tag: ["math", "code"], ignored: undefined },
  });
  expect(await paramRes.json()).toEqual({
    id: "ada lovelace",
    raw: "ada lovelace",
    tags: ["math", "code"],
  });

  // 通配符路由 /*。
  expect(await (await app.inject("/files/docs/2026/spec.md")).json()).toEqual({
    wildcard: "docs/2026/spec.md",
  });

  // POST JSON 自动序列化与自定义 Request 实例透传。
  const postRes = await app.inject({ method: "POST", path: "/echo", body: { hello: "world" } });
  expect(postRes.status).toBe(201);
  expect(await postRes.json()).toEqual({
    body: { hello: "world" },
    ct: "application/json; charset=utf-8",
  });
  const directReqRes = await app.server.fetch(new Request("http://example.test/users/me"));
  expect(await directReqRes.json()).toEqual({ route: "static-me" });

  // SSE 路由通过 inject 完整工作。
  const sseRes = await app.inject("/events");
  expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
  expect(await sseRes.text()).toContain('event: ping\ndata: {"ok":true}\n\n');

  // 应用关闭后 inject 拒绝。
  await app.close();
  await expect(app.inject("/users/me")).rejects.toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// P1.7: enableShutdownHooks(onAfterClose / array)、[Symbol.asyncDispose]、forRootAsync 校验、Multipart 限制
// ---------------------------------------------------------------------------

test("P1.7 enableShutdownHooks supports array shorthand and onAfterClose; Symbol.asyncDispose closes app & server; forRootAsync validates eagerly", async () => {
  // forRootAsync 调用期即校验参数合法性。
  expect(() => HttpModule.forRootAsync(null as never)).toThrow(HttpDefinitionError);
  expect(() => HttpModule.forRootAsync([] as never)).toThrow(HttpDefinitionError);
  expect(() => HttpModule.forRootAsync({} as never)).toThrow(HttpDefinitionError);
  expect(() =>
    HttpModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
  ).toThrow(HttpDefinitionError);
  expect(() => HttpModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never })).toThrow(
    HttpDefinitionError,
  );

  // enableShutdownHooks 支持信号数组与 onAfterClose。
  const events: string[] = [];
  class DestroyProbe {
    static readonly inject = [] as const;
    onModuleDestroy() {
      events.push("module-destroy");
    }
  }
  const feature = defineModule({ name: "Hooks", providers: [DestroyProbe] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot()],
    }),
  );
  const before = process.listenerCount("SIGTERM");
  app.enableShutdownHooks({
    signals: ["SIGTERM"],
    onAfterClose: async () => {
      events.push("after-close");
    },
  });
  expect(process.listenerCount("SIGTERM")).toBe(before + 1);
  await app[Symbol.asyncDispose]();
  expect(process.listenerCount("SIGTERM")).toBe(before);
  expect(events).toEqual(["module-destroy", "after-close"]);

  // 信号数组简写 + HttpServer[Symbol.asyncDispose]()。
  const app2 = await HttpFactory.create(
    defineModule({
      name: "Root2",
      imports: [HttpModule.forRoot()],
    }),
  );
  app2.enableShutdownHooks(["SIGINT"]);
  await app2.server[Symbol.asyncDispose]();
  expect(app2.server.state).toBe("stopped");
  await app2.close();
});

test("P1.7 & P2.4 multipart upload limits enforce 413/415 and decodeBody avoids cloning unless preserveRawBody: true", async () => {
  const anyBody = z.any();

  @Controller("/upload")
  class UploadController {
    @Post("/default", { body: anyBody })
    defaultBody(ctx: RouteContext<{ body: typeof anyBody }>) {
      return { body: ctx.body, bodyUsed: ctx.req.bodyUsed };
    }

    @Post("/preserved", { body: anyBody, preserveRawBody: true })
    async preservedBody(ctx: RouteContext<{ body: typeof anyBody }>) {
      const beforeRead = ctx.req.bodyUsed;
      const raw = await ctx.req.json();
      return { body: ctx.body, beforeRead, raw };
    }

    @Post("/limited", {
      body: anyBody,
      limits: { maxFileSize: 10, maxFiles: 1, allowedMimeTypes: ["image/*", "text/plain"] },
    })
    limited(ctx: RouteContext<{ body: typeof anyBody }>) {
      const file = (ctx.body as Record<string, unknown>).file as File;
      return { name: file.name, size: file.size, type: file.type };
    }
  }
  localMetadata(UploadController);

  const feature = defineModule({ name: "Upload", providers: [UploadController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot()],
    }),
  );
  apps.push(app);

  // P2.4 默认不克隆 request（bodyUsed === true），显式 preserveRawBody: true 才克隆。
  const defRes = await app.inject({ method: "POST", path: "/upload/default", json: { x: 1 } });
  expect(await defRes.json()).toEqual({ body: { x: 1 }, bodyUsed: true });

  const presRes = await app.inject({ method: "POST", path: "/upload/preserved", json: { x: 2 } });
  expect(await presRes.json()).toEqual({ body: { x: 2 }, beforeRead: false, raw: { x: 2 } });

  // 合法文件上传通过。
  const okForm = new FormData();
  okForm.append("file", new File(["hello"], "hi.txt", { type: "text/plain" }));
  const okRes = await app.inject({ method: "POST", path: "/upload/limited", body: okForm });
  expect(okRes.status).toBe(201);
  expect(await okRes.json()).toEqual({
    name: "hi.txt",
    size: 5,
    type: expect.stringContaining("text/plain"),
  });

  // 通配 MIME（image/*）通过。
  const imgForm = new FormData();
  imgForm.append("file", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
  expect(
    (await app.inject({ method: "POST", path: "/upload/limited", body: imgForm })).status,
  ).toBe(201);

  // 单文件超大小 -> 413。
  const bigForm = new FormData();
  bigForm.append("file", new File(["0123456789012345"], "big.txt", { type: "text/plain" }));
  const bigRes = await app.inject({ method: "POST", path: "/upload/limited", body: bigForm });
  expect(bigRes.status).toBe(413);

  // 文件数量超限 -> 413。
  const twoFiles = new FormData();
  twoFiles.append("f1", new File(["a"], "a.txt", { type: "text/plain" }));
  twoFiles.append("f2", new File(["b"], "b.txt", { type: "text/plain" }));
  const manyRes = await app.inject({ method: "POST", path: "/upload/limited", body: twoFiles });
  expect(manyRes.status).toBe(413);

  // 非白名单 MIME -> 415。
  const badMime = new FormData();
  badMime.append("file", new File(["exe"], "bad.exe", { type: "application/x-msdownload" }));
  const mimeRes = await app.inject({ method: "POST", path: "/upload/limited", body: badMime });
  expect(mimeRes.status).toBe(415);

  // 非法 limits / preserveRawBody 声明在装饰期报错。
  expect(() => {
    @Controller("/bad-limits")
    class BadLimits {
      @Post("/a", { limits: { maxFileSize: 0 } })
      a() {
        return "x";
      }
    }
    return BadLimits;
  }).toThrow(HttpDefinitionError);
  expect(() => {
    @Controller("/bad-limits2")
    class BadLimits2 {
      @Post("/a", { preserveRawBody: "yes" as never })
      a() {
        return "x";
      }
    }
    return BadLimits2;
  }).toThrow(HttpDefinitionError);
  expect(() => {
    @Controller("/bad-limits3")
    class BadLimits3 {
      @Post("/a", { limits: { maxFiles: -1 } })
      a() {
        return "x";
      }
    }
    return BadLimits3;
  }).toThrow(HttpDefinitionError);
  expect(() => {
    @Controller("/bad-limits4")
    class BadLimits4 {
      @Post("/a", { limits: { allowedMimeTypes: [""] } })
      a() {
        return "x";
      }
    }
    return BadLimits4;
  }).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// P2: onAbort 被动钩子、粗粒度超时轮、CookieJar 原地追加、响应助手零空分配
// ---------------------------------------------------------------------------

test("P2.1 RequestContext.onAbort notifies without creating AbortController and cleans up on unsubscribe", () => {
  let added = 0;
  let removed = 0;
  let capturedIncoming: (() => void) | undefined;
  const fakeSignal = {
    aborted: false,
    reason: undefined as unknown,
    addEventListener(_type: string, fn: () => void) {
      added++;
      capturedIncoming = fn;
    },
    removeEventListener(_type: string, fn: () => void) {
      if (fn === capturedIncoming) {
        removed++;
        capturedIncoming = undefined;
      }
    },
  } as unknown as AbortSignal;

  const req = {
    url: "http://localhost/abort-unit",
    headers: new Headers(),
    signal: fakeSignal,
  } as unknown as BunRequest;
  const ctx = new RequestContext(req, fakeRoute(), fakeModuleRef());

  const reasons: unknown[] = [];
  const off = ctx.onAbort((reason) => reasons.push(reason));
  expect(added).toBe(1);
  expect(removed).toBe(0);

  // 取消最后一个被动监听且未访问 ctx.signal 时，立即移除入站监听。
  off();
  expect(removed).toBe(1);

  // 重新订阅并通过 ctx.abort() 触发（仍隔离抛错回调且正确传递 reason）。
  ctx.onAbort(() => {
    throw new Error("listener crash");
  });
  ctx.onAbort((reason) => reasons.push(reason));
  const boom = new Error("timeout-reason");
  ctx.abort(boom);
  expect(reasons).toEqual([boom]);

  // 已经 abort 后再注册 onAbort 立即同步收到 reason，后续读取 signal 也是 aborted。
  const late: unknown[] = [];
  ctx.onAbort((reason) => late.push(reason));
  expect(late).toEqual([boom]);
  expect(ctx.signal.aborted).toBe(true);
  expect(ctx.signal.reason).toBe(boom);

  // 已正常 dispose 的上下文不再注册或触发 onAbort。
  const ctx2 = new RequestContext(
    new Request("http://localhost/closed") as unknown as BunRequest,
    fakeRoute(),
    fakeModuleRef(),
  );
  ctx2.dispose();
  let calledAfterDispose = false;
  ctx2.onAbort(() => {
    calledAfterDispose = true;
  });
  expect(calledAfterDispose).toBe(false);

  // 入站 signal 触发时同时通知 onAbort 回调。
  const controller = new AbortController();
  const ctx3 = new RequestContext(
    new Request("http://localhost/in", { signal: controller.signal }) as unknown as BunRequest,
    fakeRoute(),
    fakeModuleRef(),
  );
  const incomingReasons: unknown[] = [];
  ctx3.onAbort((reason) => incomingReasons.push(reason));
  controller.abort("client-gone");
  expect(incomingReasons).toEqual(["client-gone"]);
});

test("P2.2 RequestTracker.scheduleTimeout uses precise timers <1000ms and shared coarse wheel >=1000ms", async () => {
  const tracker = new RequestTracker<{ abort(): void }>();

  // 亚秒级精确超时路径。
  let firedFast = false;
  const cancelFast = tracker.scheduleTimeout(15, () => {
    firedFast = true;
  });
  await Bun.sleep(35);
  expect(firedFast).toBe(true);
  cancelFast(); // 幂等

  // 取消未触发的精确超时。
  let cancelledFast = false;
  const cancelFast2 = tracker.scheduleTimeout(20, () => {
    cancelledFast = true;
  });
  cancelFast2();
  await Bun.sleep(35);
  expect(cancelledFast).toBe(false);

  // 粗粒度共享超时轮（>= 1000ms）：登记与取消以及 clear() 清理。
  let coarseFired = false;
  const cancelCoarse = tracker.scheduleTimeout(5_000, () => {
    coarseFired = true;
  });
  cancelCoarse();
  expect(coarseFired).toBe(false);

  // 验证粗粒度超时轮在真实到期时触发。
  let coarseTriggered = false;
  const cancelRealCoarse = tracker.scheduleTimeout(1_000, () => {
    coarseTriggered = true;
  });
  const deadline = Date.now() + 1_600;
  while (!coarseTriggered && Date.now() < deadline) await Bun.sleep(50);
  expect(coarseTriggered).toBe(true);
  cancelRealCoarse();
  tracker.clear();
});

test("P2.5 & P2.6 CookieJar clones responses without mutating the source, and response helpers handle omitted init", async () => {
  const req = new Request("http://localhost/") as unknown as BunRequest;
  const jar = new CookieJar(req);
  jar.set("sid", "abc", { httpOnly: true });

  // 头可变时原地追加 Set-Cookie 避免克隆 Response。
  const mutable = new Response("ok");
  const applied = jar.apply(mutable);
  expect(applied).toBe(mutable);
  expect(applied.headers.getSetCookie()).toContainEqual(expect.stringContaining("sid=abc"));

  // 头不可变也不影响合并：总是从源响应构造新的 Headers，保留原有头与 Set-Cookie。
  const immutable = new Response("locked", {
    status: 302,
    headers: { location: "https://example.com/next" },
  });
  Object.defineProperty(immutable.headers, "append", {
    value() {
      throw new TypeError("Headers are immutable");
    },
  });
  const cloned = jar.apply(immutable);
  expect(cloned).not.toBe(immutable);
  expect(cloned.status).toBe(302);
  expect(cloned.headers.get("location")).toBe("https://example.com/next");
  expect(cloned.headers.getSetCookie()).toContainEqual(expect.stringContaining("sid=abc"));

  // 响应助手省略 init 与仅传 status 时的快路径。
  const j = json({ ok: true });
  expect(j.status).toBe(200);
  expect(await j.json()).toEqual({ ok: true });

  const t1 = text("plain");
  expect(t1.status).toBe(200);
  expect(t1.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  const t2 = text("created", { status: 201 });
  expect(t2.status).toBe(201);
  expect(t2.headers.get("content-type")).toBe("text/plain; charset=utf-8");

  const h1 = html("<p>hi</p>");
  expect(h1.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const h2 = html("<p>hi</p>", { status: 202 });
  expect(h2.status).toBe(202);
  expect(h2.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const h3 = html("<p>hi</p>", { headers: { "x-html": "1" } });
  expect(h3.headers.get("x-html")).toBe("1");
  expect(h3.headers.get("content-type")).toBe("text/html; charset=utf-8");

  expect(noContent().status).toBe(204);
  expect(noContent({ headers: { "x-empty": "1" } }).headers.get("x-empty")).toBe("1");
});

test("P0.4 allowDuringDrain and built-in healthCheck liveness work through inject() during draining", async () => {
  @Controller("/app")
  class DrainTestController {
    @Get("/work")
    work() {
      return { ok: true };
    }

    @Get("/custom-probe")
    probe() {
      return { alive: true };
    }
  }
  localMetadata(DrainTestController);

  const inlineProbe: HttpMiddleware = {
    matchMethods: ["GET", "HEAD"],
    matchPaths: ["/livez", "/readyz"],
    drainExemptPaths: ["/livez"],
    handle(ctx, next) {
      const p = new URL(ctx.request.url).pathname;
      if (p === "/livez" || p === "/readyz") return ctx.json({ status: "ok" });
      return next();
    },
  };

  const feature = defineModule({ name: "DrainUnit", providers: [DrainTestController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [inlineProbe],
          shutdown: {
            allowDuringDrain: (req) => new URL(req.url).pathname === "/app/custom-probe",
          },
        }),
      ],
    }),
  );
  apps.push(app);

  // 先预热编译路由。
  expect((await app.inject("/app/work")).status).toBe(200);
  expect((await app.inject("/livez")).status).toBe(200);
  expect((await app.inject("/readyz")).status).toBe(200);

  // 构造期校验非法 allowDuringDrain 与非法 prefix。
  const logger = createLogger({ level: "silent" });
  expect(
    () => new HttpServer({ shutdown: { allowDuringDrain: "bad" as never } }, {} as never, logger),
  ).toThrow(HttpDefinitionError);
  expect(() => new HttpServer({ prefix: 123 as never }, {} as never, logger)).toThrow(
    HttpDefinitionError,
  );
});

test("edge coverage: HandlerInput.ip/onAbort, inject URLSearchParams/full URL/mid-wildcard, and onAfterClose error isolation", async () => {
  const qSchema = z.object({ tag: z.string() });
  const abortedLog: unknown[] = [];

  @Controller("/")
  class EdgeController {
    @Get("/validated-meta", { query: qSchema })
    meta(ctx: RouteContext<{ query: typeof qSchema }>) {
      const off = ctx.onAbort((reason) => abortedLog.push(reason));
      ctx.abort("manual-stop");
      off();
      return { ip: ctx.ip, tag: ctx.query.tag };
    }

    @Get("/proxy/*/tail")
    midWild(ctx: RouteContext<"/proxy/*/tail">) {
      return { mid: ctx.params["*"] };
    }
  }
  localMetadata(EdgeController);

  const feature = defineModule({ name: "Edge", providers: [EdgeController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot()],
    }),
  );
  apps.push(app);

  // URLSearchParams 查询参数 + HandlerInput.ip / onAbort
  const r1 = await app.inject({
    url: "http://example.test/validated-meta",
    query: new URLSearchParams("tag=ok"),
    remoteAddress: "127.0.0.9",
  });
  expect(await r1.json()).toEqual({ ip: "127.0.0.9", tag: "ok" });
  expect(abortedLog).toEqual(["manual-stop"]);

  // 完整 URL 字符串、中间通配符与未命中动态路由。
  expect(await (await app.inject("http://example.test/proxy/seg1/tail")).json()).toEqual({
    mid: "seg1",
  });
  expect((await app.inject("/proxy/seg1/other")).status).toBe(404);
  expect((await app.inject({ method: "POST", path: "/proxy/seg1/tail" })).status).toBe(404);

  // onAfterClose 在正常 close 后抛错会向上传播；在主关闭流程已失败时保留主错误不覆盖。
  const appHookErr = await HttpFactory.create(
    defineModule({
      name: "HookErrRoot",
      imports: [HttpModule.forRoot()],
    }),
  );
  appHookErr.enableShutdownHooks({
    signals: [],
    onAfterClose: () => {
      throw new Error("after-close boom");
    },
  });
  await expect(appHookErr.close()).rejects.toThrow("after-close boom");

  class FailingDestroy {
    static readonly inject = [] as const;
    onModuleDestroy() {
      throw new Error("primary destroy boom");
    }
  }
  let afterCloseRan = false;
  const appBothErr = await HttpFactory.create(
    defineModule({
      name: "BothErrRoot",
      imports: [defineModule({ name: "FD", providers: [FailingDestroy] }), HttpModule.forRoot()],
    }),
  );
  appBothErr.enableShutdownHooks({
    signals: [],
    onAfterClose: () => {
      afterCloseRan = true;
      throw new Error("secondary hook boom");
    },
  });
  await expect(appBothErr.close()).rejects.toThrow();
  expect(afterCloseRan).toBe(true);
});
