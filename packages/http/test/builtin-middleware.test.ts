import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  bodyLimit,
  Controller,
  cors,
  csrf,
  etag,
  Get,
  healthCheck,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  rateLimit,
  securityHeaders,
  Sse,
  type HttpApp,
  type HttpContext,
  type MiddlewareInput,
  type RateLimitStore,
} from "../index.ts";
import { localMetadata } from "./support.ts";

const apps: HttpApp[] = [];

test("built-in middleware rejects unknown options at configuration time", () => {
  for (const factory of [cors, csrf, etag, securityHeaders, healthCheck, bodyLimit, rateLimit]) {
    expect(() => factory({ typo: true } as never)).toThrow(/unknown option "typo"/i);
  }
});

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

@Controller("/api")
class SampleController {
  @Get("/hello")
  hello() {
    return { message: "hello" };
  }

  @Post("/items")
  async create(ctx: HttpContext) {
    const text = await ctx.req.text();
    return { created: true, size: text.length };
  }

  @Get("/no-store")
  noStore() {
    return new Response(JSON.stringify({ secret: 1 }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  @Get("/preset-etag")
  presetEtag() {
    return new Response("fixed", {
      headers: { etag: '"preset-v1"', "cache-control": "public, max-age=60" },
    });
  }

  @Get("/empty-204")
  empty204() {
    return null;
  }

  @Get("/large")
  large() {
    return "x".repeat(256);
  }

  @Sse("/stream")
  async *stream() {
    yield { data: "ping" };
  }

  @Get("/redirect")
  redirectResp() {
    return Response.redirect("https://example.com/target", 302);
  }

  @Get("/custom-frame")
  customFrame() {
    return new Response("frame", { headers: { "x-frame-options": "SAMEORIGIN" } });
  }

  @Get("/immutable-headers")
  immutableHeaders() {
    const res = new Response("locked", { status: 200 });
    Object.defineProperty(res.headers, "set", {
      value() {
        throw new TypeError("Headers are immutable");
      },
    });
    return res;
  }
}
localMetadata(SampleController);

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "BuiltinMw", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

// ---------------------------------------------------------------------------
// 1. cors()
// ---------------------------------------------------------------------------

test("cors supports wildcard, credentials reflection, string/array/RegExp/function origins, preflight, and immutable responses", async () => {
  // 默认 *
  const app1 = await makeApp([cors({ exposedHeaders: ["X-Total-Count"], maxAge: 600 })]);
  const r1 = await app1.inject({ path: "/api/hello", headers: { origin: "https://a.test" } });
  expect(r1.headers.get("access-control-allow-origin")).toBe("*");
  expect(r1.headers.get("access-control-expose-headers")).toBe("X-Total-Count");

  // 不可变响应头触发安全无损克隆。
  const locked = await app1.inject({
    path: "/api/immutable-headers",
    headers: { origin: "https://a.test" },
  });
  expect(locked.status).toBe(200);
  expect(locked.headers.get("access-control-allow-origin")).toBe("*");
  expect(await locked.text()).toBe("locked");

  // 不可变响应（Response.redirect）同样可附加 CORS 头。
  const redir = await app1.inject({ path: "/api/redirect", headers: { origin: "https://a.test" } });
  expect(redir.status).toBe(302);
  expect(redir.headers.get("access-control-allow-origin")).toBe("*");

  // credentials: true + 默认 "*" 回显 Origin 并设置 Vary: Origin。
  const app2 = await makeApp([
    cors({ credentials: true, allowedHeaders: ["X-Token", "Content-Type"] }),
  ]);
  const r2 = await app2.inject({ path: "/api/hello", headers: { origin: "https://app.test" } });
  expect(r2.headers.get("access-control-allow-origin")).toBe("https://app.test");
  expect(r2.headers.get("access-control-allow-credentials")).toBe("true");
  expect(r2.headers.get("vary")).toContain("Origin");

  const pre2 = await app2.inject({
    method: "OPTIONS",
    path: "/api/items",
    headers: { origin: "https://app.test", "access-control-request-method": "POST" },
  });
  expect(pre2.status).toBe(204);
  expect(pre2.headers.get("access-control-allow-headers")).toBe("X-Token, Content-Type");

  // 数组白名单（支持混合 string 与带 /g 标志 RegExp）、Private Network Access 与预检 Vary。
  const appArr = await makeApp([
    cors({
      origin: ["https://one.test", /^https:\/\/.*\.preview\.test$/g],
      allowPrivateNetwork: true,
    }),
  ]);
  expect(
    (
      await appArr.inject({ path: "/api/hello", headers: { origin: "https://one.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://one.test");
  expect(
    (
      await appArr.inject({ path: "/api/hello", headers: { origin: "https://pr-1.preview.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://pr-1.preview.test");
  expect(
    (
      await appArr.inject({ path: "/api/hello", headers: { origin: "https://pr-2.preview.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://pr-2.preview.test");
  expect(
    (
      await appArr.inject({ path: "/api/hello", headers: { origin: "https://evil.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBeNull();
  const pnaPre = await appArr.inject({
    method: "OPTIONS",
    path: "/api/items",
    headers: {
      origin: "https://one.test",
      "access-control-request-method": "POST",
      "access-control-request-private-network": "true",
    },
  });
  expect(pnaPre.status).toBe(204);
  expect(pnaPre.headers.get("access-control-allow-private-network")).toBe("true");
  expect(pnaPre.headers.get("vary")).toContain("Access-Control-Request-Method");

  const appRe = await makeApp([cors({ origin: /^https:\/\/.*\.example\.test$/g })]);
  expect(
    (
      await appRe.inject({ path: "/api/hello", headers: { origin: "https://a.example.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://a.example.test");
  expect(
    (
      await appRe.inject({ path: "/api/hello", headers: { origin: "https://b.example.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://b.example.test");

  const appFn = await makeApp([
    cors({
      origin: async (origin) => {
        if (origin === "https://ok.test") return true;
        if (origin === "https://alias.test") return "https://canonical.test";
        return false;
      },
      optionsSuccessStatus: 200,
    }),
  ]);
  expect(
    (
      await appFn.inject({ path: "/api/hello", headers: { origin: "https://ok.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://ok.test");
  expect(
    (
      await appFn.inject({ path: "/api/hello", headers: { origin: "https://alias.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBe("https://canonical.test");
  expect(
    (
      await appFn.inject({ path: "/api/hello", headers: { origin: "https://no.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBeNull();
  const preFn = await appFn.inject({
    method: "OPTIONS",
    path: "/api/hello",
    headers: { origin: "https://ok.test", "access-control-request-method": "GET" },
  });
  expect(preFn.status).toBe(200);

  // origin: false 不附加头；preflightContinue: true 透传给下游；origin: true 回显。
  const appOff = await makeApp([cors({ origin: false })]);
  expect(
    (
      await appOff.inject({ path: "/api/hello", headers: { origin: "https://a.test" } })
    ).headers.get("access-control-allow-origin"),
  ).toBeNull();

  const appCont = await makeApp([cors({ origin: true, preflightContinue: true })]);
  const contRes = await appCont.inject({
    method: "OPTIONS",
    path: "/api/hello",
    headers: { origin: "https://a.test", "access-control-request-method": "GET" },
  });
  expect(contRes.status).toBe(404);
  expect(contRes.headers.get("access-control-allow-origin")).toBe("https://a.test");

  // 非法配置参数校验。
  expect(() => cors({ maxAge: -1 })).toThrow(HttpDefinitionError);
  expect(() => cors({ optionsSuccessStatus: 400 })).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// 2. securityHeaders()
// ---------------------------------------------------------------------------

test("securityHeaders applies sensible defaults, supports hsts/csp/overrides, and preserves handler headers", async () => {
  const app = await makeApp([
    securityHeaders({
      hsts: { maxAge: 86_400, includeSubDomains: true, preload: true },
      csp: "default-src 'self'",
      crossOriginResourcePolicy: "same-origin",
      permissionsPolicy: "geolocation=()",
    }),
  ]);

  const res = await app.inject("/api/hello");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(res.headers.get("strict-transport-security")).toBe(
    "max-age=86400; includeSubDomains; preload",
  );
  expect(res.headers.get("content-security-policy")).toBe("default-src 'self'");
  expect(res.headers.get("permissions-policy")).toBe("geolocation=()");

  // 路由自身已显式设置的头不被覆盖。
  const custom = await app.inject("/api/custom-frame");
  expect(custom.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(custom.headers.get("x-content-type-options")).toBe("nosniff");

  // 支持全部关闭与 hsts: true / string。
  const appMin = await makeApp([
    securityHeaders({
      contentTypeOptions: false,
      frameOptions: false,
      referrerPolicy: false,
      crossOriginOpenerPolicy: false,
      hsts: true,
    }),
  ]);
  const minRes = await appMin.inject("/api/hello");
  expect(minRes.headers.get("x-content-type-options")).toBeNull();
  expect(minRes.headers.get("strict-transport-security")).toBe(
    "max-age=31536000; includeSubDomains",
  );

  expect(() => securityHeaders({ hsts: { maxAge: -10 } })).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// 3. rateLimit()
// ---------------------------------------------------------------------------

test("rateLimit enforces window limits with standard headers, TooManyRequestsError 429, eviction, skip, and pluggable store", async () => {
  const app = await makeApp([
    rateLimit({
      limit: 2,
      windowMs: 60,
      maxEntries: 2,
      skip: (ctx) => ctx.headers.get("x-bypass") === "1",
    }),
  ]);

  // skip 跳过限流。
  const skipped = await app.inject({
    path: "/api/hello",
    headers: { "x-bypass": "1" },
    remoteAddress: "1.1.1.1",
  });
  expect(skipped.status).toBe(200);
  expect(skipped.headers.get("ratelimit-limit")).toBeNull();

  // 第 1、2 次放行并输出 RateLimit-* 头。
  const r1 = await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" });
  expect(r1.status).toBe(200);
  expect(r1.headers.get("ratelimit-limit")).toBe("2");
  expect(r1.headers.get("ratelimit-remaining")).toBe("1");
  expect(Number(r1.headers.get("ratelimit-reset"))).toBeGreaterThanOrEqual(0);

  const r2 = await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" });
  expect(r2.status).toBe(200);
  expect(r2.headers.get("ratelimit-remaining")).toBe("0");

  // 第 3 次超限返回 429 + Retry-After + RateLimit-* 头。
  const r3 = await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" });
  expect(r3.status).toBe(429);
  expect(await r3.json()).toEqual({ statusCode: 429, message: "Too Many Requests" });
  expect(r3.headers.get("ratelimit-limit")).toBe("2");
  expect(r3.headers.get("ratelimit-remaining")).toBe("0");
  expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

  // 满容量时先探测过期项，否则驱逐最久未使用的 LRU 键（不再返回全局 429）。
  expect((await app.inject({ path: "/api/hello", remoteAddress: "2.2.2.2" })).status).toBe(200);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "3.3.3.3" })).status).toBe(200);

  // 窗口过期后恢复放行。
  await Bun.sleep(75);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" })).status).toBe(200);

  // 自定义可插拔异步 store + headers: false + 自定义 message。
  const counts = new Map<string, number>();
  const customStore: RateLimitStore = {
    async consume(key, windowMs) {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { count: next, resetAt: Date.now() + windowMs };
    },
  };
  const appCustom = await makeApp([
    rateLimit({
      limit: 1,
      windowMs: 5_000,
      store: customStore,
      keyGenerator: (ctx) => ctx.headers.get("x-api-key") ?? "anon",
      headers: false,
      message: "Slow down",
    }),
  ]);
  const c1 = await appCustom.inject({ path: "/api/hello", headers: { "x-api-key": "k1" } });
  expect(c1.status).toBe(200);
  expect(c1.headers.get("ratelimit-limit")).toBeNull();
  const c2 = await appCustom.inject({ path: "/api/hello", headers: { "x-api-key": "k1" } });
  expect(c2.status).toBe(429);
  expect(await c2.json()).toEqual({ statusCode: 429, message: "Slow down" });
  expect(c2.headers.get("retry-after")).toBeTruthy();
  expect(c2.headers.get("ratelimit-limit")).toBeNull();

  // 非法参数校验。
  expect(() => rateLimit(null as never)).toThrow(HttpDefinitionError);
  expect(() => rateLimit({ limit: 0 })).toThrow(HttpDefinitionError);
  expect(() => rateLimit({ limit: 10, windowMs: -1 })).toThrow(HttpDefinitionError);
  expect(() => rateLimit({ limit: 10, maxEntries: 0 })).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// 4. healthCheck()
// ---------------------------------------------------------------------------

test("healthCheck serves liveness/readiness probes with async checks, timeouts, HEAD, and custom paths", async () => {
  let dbHealthy = true;
  let cacheShouldThrow = false;
  let slowHang = false;

  const app = await makeApp([
    healthCheck({
      livenessPath: "/health/live",
      readinessPath: "/health/ready",
      timeoutMs: 30,
      checks: {
        db: async () => dbHealthy,
        cache: () => {
          if (cacheShouldThrow) throw new Error("redis down");
        },
        slow: async () => {
          if (slowHang) await new Promise<void>(() => {});
        },
      },
    }),
  ]);

  // Liveness GET & HEAD
  const live = await app.inject("/health/live");
  expect(live.status).toBe(200);
  expect(live.headers.get("cache-control")).toBe("no-store");
  expect(await live.json()).toEqual({ status: "ok" });

  const liveHead = await app.inject({ method: "HEAD", path: "/health/live" });
  expect(liveHead.status).toBe(200);
  expect(await liveHead.text()).toBe("");

  // Readiness 全绿 -> 200
  const readyOk = await app.inject("/health/ready");
  expect(readyOk.status).toBe(200);
  expect(await readyOk.json()).toEqual({
    status: "ok",
    checks: { db: { status: "ok" }, cache: { status: "ok" }, slow: { status: "ok" } },
  });

  // 返回 false 与抛错 -> 503 并附详细检查项报告
  dbHealthy = false;
  cacheShouldThrow = true;
  const readyFail = await app.inject("/health/ready");
  expect(readyFail.status).toBe(503);
  expect(await readyFail.json()).toEqual({
    status: "error",
    checks: {
      db: { status: "error", message: "Health check returned false" },
      cache: { status: "error", message: "redis down" },
      slow: { status: "ok" },
    },
  });

  // 检查项超时 -> 503
  dbHealthy = true;
  cacheShouldThrow = false;
  slowHang = true;
  const readyTimeout = await app.inject("/health/ready");
  expect(readyTimeout.status).toBe(503);
  const timeoutBody = (await readyTimeout.json()) as {
    status: string;
    checks: { slow: { status: string; message: string } };
  };
  expect(timeoutBody.status).toBe("error");
  expect(timeoutBody.checks.slow.message).toContain("timed out");

  // 非 GET/HEAD 透传给下游；禁用探针路径时透传。
  expect((await app.inject({ method: "POST", path: "/health/live" })).status).toBe(404);
  const appDisabled = await makeApp([healthCheck({ livenessPath: false, readinessPath: false })]);
  expect((await appDisabled.inject("/livez")).status).toBe(404);
  expect((await appDisabled.inject("/readyz")).status).toBe(404);

  const overlap = await makeApp([healthCheck({ livenessPath: "/api/hello" })]);
  expect(await (await overlap.inject("/api/hello")).json()).toEqual({ status: "ok" });
  expect(() => healthCheck({ timeoutMs: 0 })).toThrow(HttpDefinitionError);
  expect(() => healthCheck({ path: "/health" } as never)).toThrow(/unknown option "path"/i);
});

// ---------------------------------------------------------------------------
// 5. csrf()
// ---------------------------------------------------------------------------

test("csrf protects unsafe methods via Sec-Fetch-Site, Origin/Referer, trustedOrigins, and double-submit cookies", async () => {
  const app = await makeApp([
    csrf({
      trustedOrigins: ["https://trusted.test", /^https:\/\/.*\.partner\.test$/g],
      skip: (ctx) => ctx.headers.get("x-webhook") === "1",
    }),
  ]);

  // 安全方法放行
  expect((await app.inject({ method: "GET", path: "/api/hello" })).status).toBe(200);

  // Sec-Fetch-Site: same-origin / none 放行，cross-site / same-site（默认）拦截
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "same-origin" },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "cross-site", origin: "https://trusted.test" },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "cross-site", origin: "https://a.partner.test" },
      })
    ).status,
  ).toBe(201);

  // 无 Sec-Fetch-Site 时回退 Origin / Referer 同源与白名单校验
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { host: "app.test", origin: "http://app.test" },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { host: "app.test", origin: "https://evil.test" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { host: "app.test", origin: "null" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { host: "app.test", referer: "http://app.test/form" },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { host: "app.test", referer: "https://evil.test/phish" },
      })
    ).status,
  ).toBe(403);

  // 无来源头且未启用 doubleSubmit 时默认拒绝（requireOrigin 默认为 ds === undefined），skip 可豁免
  expect((await app.inject({ method: "POST", path: "/api/items" })).status).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "none" },
      })
    ).status,
  ).toBe(201);
  // 显式非法 Origin 优先于 Sec-Fetch-Site: none 拒绝（防止绕过）
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "none", origin: "https://evil.test" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/api/items",
        headers: { "x-webhook": "1", "sec-fetch-site": "cross-site" },
      })
    ).status,
  ).toBe(201);

  // doubleSubmit + allowSameSite + requireOrigin
  const appStrict = await makeApp([
    csrf({
      allowSameSite: true,
      requireOrigin: true,
      doubleSubmit: { cookieName: "xsrf", headerName: "x-xsrf" },
      message: "Bad CSRF token",
    }),
  ]);
  const getRes = await appStrict.inject({ method: "GET", path: "/api/hello" });
  const xsrfCookie = getRes.headers.getSetCookie().find((c) => c.startsWith("xsrf="))!;
  expect(xsrfCookie).toBeTruthy();
  const token = xsrfCookie.split(";")[0]!.slice("xsrf=".length);

  // 缺来源头被 requireOrigin 拒绝
  const noOrigin = await appStrict.inject({
    method: "POST",
    path: "/api/items",
    headers: { cookie: `xsrf=${token}`, "x-xsrf": token },
  });
  expect(noOrigin.status).toBe(403);
  expect(await noOrigin.json()).toEqual({ statusCode: 403, message: "Bad CSRF token" });

  // same-site 放行且双提交校验通过
  expect(
    (
      await appStrict.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "same-site", cookie: `xsrf=${token}`, "x-xsrf": token },
      })
    ).status,
  ).toBe(201);

  // 双提交令牌不匹配 -> 403
  expect(
    (
      await appStrict.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "same-origin", cookie: `xsrf=${token}`, "x-xsrf": "wrong" },
      })
    ).status,
  ).toBe(403);

  expect(() => csrf(null as never)).toThrow(HttpDefinitionError);
  expect(() => csrf({ doubleSubmit: { cookieName: " " } })).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// 6. bodyLimit()
// ---------------------------------------------------------------------------

test("bodyLimit rejects oversized Content-Length and chunked streams with 413 while leaving valid bodies unconsumed", async () => {
  const app = await makeApp([bodyLimit({ maxBytes: 16, message: "Payload too big" })]);

  // 合法请求体通过，且下游 handler 仍可完整读取 body
  const okRes = await app.inject({
    method: "POST",
    path: "/api/items",
    body: "1234567890",
  });
  expect(okRes.status).toBe(201);
  expect(await okRes.json()).toEqual({ created: true, size: 10 });

  // 声明 Content-Length 超限 -> 413
  const headerTooBig = await app.inject({
    method: "POST",
    path: "/api/items",
    headers: { "content-length": "64" },
    body: "x".repeat(64),
  });
  expect(headerTooBig.status).toBe(413);
  expect(await headerTooBig.json()).toEqual({ statusCode: 413, message: "Payload too big" });

  // 无 Content-Length 的流式请求体（ReadableStream）超限 -> 413
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("1234567890"));
      controller.enqueue(new TextEncoder().encode("1234567890"));
      controller.close();
    },
  });
  const streamTooBig = await app.server.fetch(
    new Request("http://localhost/api/items", { method: "POST", body: stream }),
  );
  expect(streamTooBig.status).toBe(413);

  const server = await app.listen(0);
  const live = await fetch(new URL("/api/items", server.url), { method: "POST", body: "valid" });
  expect(live.status).toBe(201);
  expect(await live.json()).toEqual({ created: true, size: 5 });

  expect(() => bodyLimit(null as never)).toThrow(HttpDefinitionError);
  expect(() => bodyLimit({ maxBytes: 0 })).toThrow(HttpDefinitionError);
});

// ---------------------------------------------------------------------------
// 7. etag()
// ---------------------------------------------------------------------------

test("etag generates weak/strong ETags, handles If-None-Match 304, and skips no-store, 204, SSE, and oversized bodies", async () => {
  const app = await makeApp([etag({ maxBytes: 128 })]);

  // 首次 GET 返回弱 ETag
  const r1 = await app.inject("/api/hello");
  expect(r1.status).toBe(200);
  const tag = r1.headers.get("etag");
  expect(tag).toMatch(/^W\/"[0-9a-f]+-[A-Za-z0-9_-]+"$/);

  // If-None-Match 命中（精确、强弱等价、多列表、*）-> 304 空体
  const r304 = await app.inject({ path: "/api/hello", headers: { "if-none-match": tag! } });
  expect(r304.status).toBe(304);
  expect(r304.headers.get("etag")).toBe(tag);
  expect(await r304.text()).toBe("");

  const strongTag = tag!.slice(2);
  const r304List = await app.inject({
    path: "/api/hello",
    headers: { "if-none-match": `"other", ${strongTag}` },
  });
  expect(r304List.status).toBe(304);

  const r304Wild = await app.inject({ path: "/api/hello", headers: { "if-none-match": "*" } });
  expect(r304Wild.status).toBe(304);

  // 复用路由预设 ETag 并保留 Cache-Control
  const preset = await app.inject({
    path: "/api/preset-etag",
    headers: { "if-none-match": '"preset-v1"' },
  });
  expect(preset.status).toBe(304);
  expect(preset.headers.get("cache-control")).toBe("public, max-age=60");
  expect((await app.inject("/api/preset-etag")).headers.get("etag")).toBe('"preset-v1"');

  // 跳过 POST、no-store、204、超大响应、SSE
  expect(
    (await app.inject({ method: "POST", path: "/api/items", body: "a" })).headers.get("etag"),
  ).toBeNull();
  expect((await app.inject("/api/no-store")).headers.get("etag")).toBeNull();
  expect((await app.inject("/api/empty-204")).headers.get("etag")).toBeNull();
  expect((await app.inject("/api/large")).headers.get("etag")).toBeNull();
  const sseRes = await app.inject("/api/stream");
  expect(sseRes.headers.get("etag")).toBeNull();
  await sseRes.body?.cancel();

  // 强 ETag 模式
  const appStrong = await makeApp([etag({ weak: false })]);
  const strongRes = await appStrong.inject("/api/hello");
  expect(strongRes.headers.get("etag")).toMatch(/^"[0-9a-f]+-[A-Za-z0-9_-]+"$/);

  expect(() => etag(null as never)).toThrow(HttpDefinitionError);
  expect(() => etag({ maxBytes: 0 })).toThrow(HttpDefinitionError);
});
