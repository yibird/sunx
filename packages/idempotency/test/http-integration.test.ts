import { describe, expect, it } from "bun:test";
import { createToken, defineModule, Injectable } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  Get,
  HttpError,
  HttpFactory,
  HttpModule,
  Post,
  Sse,
  type HttpContext,
  type RouteContext,
} from "@sunxjs/http";
import {
  getIdempotencyContext,
  IdempotencyMiddleware,
  IdempotencyModule,
  Idempotent,
  MemoryIdempotencyStore,
  RedisIdempotencyStore,
  SkipIdempotency,
  type IdempotencyStore,
  type RedisIdempotencyClient,
} from "../index.ts";
import { createFakeRedisClient } from "../src/testing/contracts.ts";

const orderBodySchema = createSchemaAdapter<{ readonly item: string; readonly amount: number }>(
  (input) => {
    if (
      typeof input === "object" &&
      input !== null &&
      typeof (input as Record<string, unknown>).item === "string" &&
      typeof (input as Record<string, unknown>).amount === "number"
    ) {
      return { value: input as { item: string; amount: number } };
    }
    return { issues: [{ message: "Invalid order body" }] };
  },
);

describe("@sunxjs/idempotency HTTP integration", () => {
  it("rejects protected routes before listening when their middleware is missing", async () => {
    @Injectable()
    @Controller("/orders")
    class Orders {
      @Idempotent()
      @Post("/")
      create() {
        throw new Error("must not execute");
      }
    }
    const app = await HttpFactory.create(
      defineModule({ providers: [Orders], imports: [HttpModule.forRoot()] }),
    );
    try {
      await expect(app.listen(0)).rejects.toThrow(/IdempotencyMiddleware/);
      expect(app.server.port).toBeUndefined();
    } finally {
      await app.close();
    }
  });
  it("replays @Idempotent endpoint responses, validates fingerprints, and supports custom keys + schema validation", async () => {
    const sharedRedis = createFakeRedisClient({ mode: "bun" });
    const REDIS_CLIENT = createToken<RedisIdempotencyClient>("test:redis");

    const redisModule = defineModule({
      name: "SharedRedisModule",
      providers: [{ provide: REDIS_CLIENT, useValue: sharedRedis }],
      exports: [REDIS_CLIENT],
    });

    let createCount = 0;
    let customKeyCount = 0;
    let bodyKeyCount = 0;
    let unguardedCount = 0;
    let flakyCount = 0;
    let lastContextKey: string | undefined;

    @Injectable()
    @Controller("/orders")
    class OrdersController {
      @Post("/", { body: orderBodySchema })
      @Idempotent({
        exposeKeyHeader: true,
      })
      create(ctx: RouteContext<{ body: typeof orderBodySchema }>) {
        createCount += 1;
        lastContextKey = getIdempotencyContext(ctx)?.rawKey;
        ctx.cookies.set("session", "secret-cookie-must-not-replay");
        return ctx.json(
          { orderId: `ord_${createCount}`, item: ctx.body.item, amount: ctx.body.amount },
          { status: 201, headers: { "x-custom-resp": "v1" } },
        );
      }

      @Post("/:orderId/pay")
      @Idempotent({
        key: (ctx) => {
          const userId = ctx.headers.get("x-user-id");
          return userId ? `pay:${ctx.params.orderId}:${userId}` : undefined;
        },
        keyPrefix: "payments",
      })
      pay(ctx: HttpContext<{ orderId: string }>) {
        customKeyCount += 1;
        return { paid: true, orderId: ctx.params.orderId, seq: customKeyCount };
      }

      @Post("/from-body", { body: orderBodySchema })
      @Idempotent({
        // 演示异步自定义 key 从克隆请求体中提取业务单号，同时不破坏后续 schema 校验
        key: async (ctx) => {
          const parsed = (await ctx.req.clone().json()) as { item?: string };
          return parsed.item ? `item:${parsed.item}` : undefined;
        },
      })
      fromBody(ctx: RouteContext<{ body: typeof orderBodySchema }>) {
        bodyKeyCount += 1;
        return { item: ctx.body.item, seq: bodyKeyCount };
      }

      @Post("/optional")
      @Idempotent({ required: false, header: "X-Request-Id" })
      optional(ctx: HttpContext) {
        return { ok: true, header: ctx.headers.get("x-request-id") };
      }

      @Post("/flaky")
      @Idempotent()
      flaky() {
        flakyCount += 1;
        if (flakyCount === 1) {
          throw new HttpError(500, "temporary downstream failure");
        }
        return { attempt: flakyCount };
      }

      @Post("/no-content")
      @Idempotent()
      noContent(ctx: HttpContext) {
        return ctx.noContent();
      }

      @Post("/binary")
      @Idempotent()
      binary() {
        return new Response(new Uint8Array([0, 1, 2, 255]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }

      @Get("/plain")
      plain() {
        unguardedCount += 1;
        return { count: unguardedCount };
      }
    }

    const ordersModule = defineModule({
      name: "OrdersModule",
      providers: [OrdersController],
    });

    // 通过 forRootAsync 从容器复用共享 Redis 连接
    const idempotencyModule = IdempotencyModule.forRootAsync({
      imports: [redisModule],
      inject: [REDIS_CLIENT],
      useFactory: (redis) => ({
        store: new RedisIdempotencyStore({ client: redis, keyPrefix: "app:idem" }),
        ttl: 60_000,
      }),
    });

    const httpModule = HttpModule.forRoot({
      imports: [idempotencyModule],
      middleware: [IdempotencyMiddleware],
      server: { port: 0 },
    });

    const root = defineModule({
      name: "Root",
      imports: [redisModule, ordersModule, idempotencyModule, httpModule],
    });

    const app = await HttpFactory.create(root);
    const server = await app.listen(0);
    const base = server.url!.replace(/\/$/, "");

    try {
      // 1. 缺失必填 Idempotency-Key -> 400
      const missingRes = await fetch(`${base}/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ item: "book", amount: 10 }),
      });
      expect(missingRes.status).toBe(400);
      expect(createCount).toBe(0);

      // 2. 含控制字符的非法 Key -> 400
      const badKeyRes = await fetch(`${base}/orders`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "   ",
        },
        body: JSON.stringify({ item: "book", amount: 10 }),
      });
      expect(badKeyRes.status).toBe(400);

      // 3. 首次请求正常执行 (201)
      const firstRes = await fetch(`${base}/orders?b=2&a=1`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "idem-001",
        },
        body: JSON.stringify({ item: "book", amount: 10 }),
      });
      expect(firstRes.status).toBe(201);
      expect(firstRes.headers.get("idempotency-replayed")).toBeNull();
      expect(firstRes.headers.get("idempotency-key")).toBe("idem-001");
      expect(firstRes.headers.get("set-cookie")).toContain("session=secret-cookie-must-not-replay");
      expect(await firstRes.json()).toEqual({ orderId: "ord_1", item: "book", amount: 10 });
      expect(lastContextKey).toBe("idem-001");
      expect(createCount).toBe(1);

      // 4. 重复请求（query 参数顺序不同但等价）-> 重放缓存，不执行处理器，且不泄漏 Set-Cookie
      const replayRes = await fetch(`${base}/orders?a=1&b=2`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "idem-001",
        },
        body: JSON.stringify({ item: "book", amount: 10 }),
      });
      expect(replayRes.status).toBe(201);
      expect(replayRes.headers.get("idempotency-replayed")).toBe("true");
      expect(replayRes.headers.get("x-custom-resp")).toBe("v1");
      expect(replayRes.headers.get("set-cookie")).toBeNull();
      expect(await replayRes.json()).toEqual({ orderId: "ord_1", item: "book", amount: 10 });
      expect(createCount).toBe(1);

      // 5. 相同 Key 不同请求体 -> 422 指纹不一致
      const mismatchRes = await fetch(`${base}/orders?a=1&b=2`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "idem-001",
        },
        body: JSON.stringify({ item: "book", amount: 999 }),
      });
      expect(mismatchRes.status).toBe(422);
      expect(createCount).toBe(1);

      // 6. 不同 Key -> 独立执行
      const secondKeyRes = await fetch(`${base}/orders?a=1&b=2`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "idem-002",
        },
        body: JSON.stringify({ item: "book", amount: 10 }),
      });
      expect(secondKeyRes.status).toBe(201);
      expect(secondKeyRes.headers.get("idempotency-replayed")).toBeNull();
      expect(await secondKeyRes.json()).toEqual({ orderId: "ord_2", item: "book", amount: 10 });
      expect(createCount).toBe(2);

      // 7. 自定义 key 函数（基于 params + header）
      const pay1 = await fetch(`${base}/orders/42/pay`, {
        method: "POST",
        headers: { "x-user-id": "u-7" },
      });
      expect(pay1.status).toBe(201);
      expect(await pay1.json()).toEqual({ paid: true, orderId: "42", seq: 1 });

      const pay2 = await fetch(`${base}/orders/42/pay`, {
        method: "POST",
        headers: { "x-user-id": "u-7" },
      });
      expect(pay2.status).toBe(201);
      expect(pay2.headers.get("idempotency-replayed")).toBe("true");
      expect(await pay2.json()).toEqual({ paid: true, orderId: "42", seq: 1 });
      expect(customKeyCount).toBe(1);

      // 自定义 key 缺失返回 undefined -> 400
      const payMissing = await fetch(`${base}/orders/42/pay`, { method: "POST" });
      expect(payMissing.status).toBe(400);

      // 8. 异步自定义 key 从 body 提取且与 schema 校验共存
      const bodyKey1 = await fetch(`${base}/orders/from-body`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ item: "sku-99", amount: 20 }),
      });
      expect(bodyKey1.status).toBe(201);
      expect(await bodyKey1.json()).toEqual({ item: "sku-99", seq: 1 });

      const bodyKey2 = await fetch(`${base}/orders/from-body`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ item: "sku-99", amount: 20 }),
      });
      expect(bodyKey2.headers.get("idempotency-replayed")).toBe("true");
      expect(await bodyKey2.json()).toEqual({ item: "sku-99", seq: 1 });
      expect(bodyKeyCount).toBe(1);

      // 9. required: false 无头直接放行
      const optRes = await fetch(`${base}/orders/optional`, { method: "POST" });
      expect(optRes.status).toBe(201);
      expect(await optRes.json()).toEqual({ ok: true, header: null });

      // 10. 首次 500 抛错自动释放锁，重试成功
      const fail1 = await fetch(`${base}/orders/flaky`, {
        method: "POST",
        headers: { "Idempotency-Key": "flaky-1" },
      });
      expect(fail1.status).toBe(500);

      const retry1 = await fetch(`${base}/orders/flaky`, {
        method: "POST",
        headers: { "Idempotency-Key": "flaky-1" },
      });
      expect(retry1.status).toBe(201);
      expect(await retry1.json()).toEqual({ attempt: 2 });

      // 11. 204 No Content 重放不抛 Fetch Response 异常
      const nc1 = await fetch(`${base}/orders/no-content`, {
        method: "POST",
        headers: { "Idempotency-Key": "nc-1" },
      });
      expect(nc1.status).toBe(204);
      const nc2 = await fetch(`${base}/orders/no-content`, {
        method: "POST",
        headers: { "Idempotency-Key": "nc-1" },
      });
      expect(nc2.status).toBe(204);
      expect(nc2.headers.get("idempotency-replayed")).toBe("true");

      // 12. 二进制响应精确重放
      const bin1 = await fetch(`${base}/orders/binary`, {
        method: "POST",
        headers: { "Idempotency-Key": "bin-1" },
      });
      expect(Array.from(new Uint8Array(await bin1.arrayBuffer()))).toEqual([0, 1, 2, 255]);
      const bin2 = await fetch(`${base}/orders/binary`, {
        method: "POST",
        headers: { "Idempotency-Key": "bin-1" },
      });
      expect(bin2.headers.get("idempotency-replayed")).toBe("true");
      expect(Array.from(new Uint8Array(await bin2.arrayBuffer()))).toEqual([0, 1, 2, 255]);

      // 13. 未标注 @Idempotent 的路由直接放行，零 Redis 写入
      const keysBefore = sharedRedis.keys().length;
      const p1 = await fetch(`${base}/orders/plain`);
      const p2 = await fetch(`${base}/orders/plain`);
      expect(await p1.json()).toEqual({ count: 1 });
      expect(await p2.json()).toEqual({ count: 2 });
      expect(sharedRedis.keys().length).toBe(keysBefore);
    } finally {
      await server.close();
      // 共享 Redis 连接由外部模块拥有，应用停机后 IdempotencyStore 不应误关共享连接
      expect(sharedRedis.closed()).toBe(false);
    }
  });

  it("supports class-level @Idempotent, @SkipIdempotency, concurrent reject/wait, lock-only, oversized response, SSE, and store failure modes", async () => {
    const fakeRedis = createFakeRedisClient({ mode: "bun" });
    let slowRelease!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      slowRelease = resolve;
    });
    let slowRuns = 0;
    let lockOnlyRuns = 0;

    @Injectable()
    @Controller("/v1")
    @Idempotent({ header: "X-Idem-Key", retryAfterSeconds: 3 })
    class ClassDecoratedController {
      @Post("/slow-reject")
      async slowReject() {
        slowRuns += 1;
        await slowGate;
        return { run: slowRuns };
      }

      @Post("/slow-wait")
      @Idempotent({ onConflict: "wait", waitTimeout: 1_000, pollInterval: 10 })
      async slowWait() {
        await Bun.sleep(40);
        return { waited: true, ts: Date.now() };
      }

      @Post("/lock-only")
      @Idempotent({ mode: "lock-only" })
      lockOnly() {
        lockOnlyRuns += 1;
        return { seq: lockOnlyRuns };
      }

      @Post("/large-skip")
      @Idempotent({ maxResponseBytes: 16, onResponseTooLarge: "skip" })
      largeSkip() {
        return { data: "x".repeat(64) };
      }

      @Post("/large-error")
      @Idempotent({ maxResponseBytes: 16, onResponseTooLarge: "error" })
      largeError() {
        return { data: "x".repeat(64) };
      }

      @Sse("/events")
      @Idempotent({ required: false })
      async *events() {
        yield { data: "hello" };
      }

      @Post("/fail-open")
      @Idempotent({ failureMode: "fail-open" })
      failOpen() {
        return { open: true };
      }

      @Get("/health")
      @SkipIdempotency()
      health() {
        return { ok: true };
      }
    }

    const mod = defineModule({ providers: [ClassDecoratedController] });
    const idempotency = IdempotencyModule.forRoot({
      redis: fakeRedis,
    });
    const http = HttpModule.forRoot({
      imports: [idempotency],
      middleware: [IdempotencyMiddleware],
      server: { port: 0 },
    });

    const app = await HttpFactory.create(defineModule({ imports: [mod, idempotency, http] }));
    const server = await app.listen(0);
    const base = server.url!.replace(/\/$/, "");

    try {
      // @SkipIdempotency 豁免类级装饰器
      const health = await fetch(`${base}/v1/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });

      // 并发 reject -> 409 + Retry-After: 3
      const req1 = fetch(`${base}/v1/slow-reject`, {
        method: "POST",
        headers: { "X-Idem-Key": "conc-1" },
      });
      await Bun.sleep(20);
      const req2 = await fetch(`${base}/v1/slow-reject`, {
        method: "POST",
        headers: { "X-Idem-Key": "conc-1" },
      });
      expect(req2.status).toBe(409);
      expect(req2.headers.get("retry-after")).toBe("3");
      slowRelease();
      const res1 = await req1;
      expect(res1.status).toBe(201);
      expect(await res1.json()).toEqual({ run: 1 });

      // 并发 wait -> 第二个请求无缝重放首个请求结果
      const [w1, w2] = await Promise.all([
        fetch(`${base}/v1/slow-wait`, { method: "POST", headers: { "X-Idem-Key": "wait-1" } }),
        (async () => {
          await Bun.sleep(10);
          return fetch(`${base}/v1/slow-wait`, {
            method: "POST",
            headers: { "X-Idem-Key": "wait-1" },
          });
        })(),
      ]);
      expect(w1.status).toBe(201);
      expect(w2.status).toBe(201);
      expect(w2.headers.get("idempotency-replayed")).toBe("true");
      expect(await w1.json()).toEqual(await w2.json());

      // lock-only 模式完成后重复请求返回 409
      const l1 = await fetch(`${base}/v1/lock-only`, {
        method: "POST",
        headers: { "X-Idem-Key": "lo-1" },
      });
      expect(l1.status).toBe(201);
      const l2 = await fetch(`${base}/v1/lock-only`, {
        method: "POST",
        headers: { "X-Idem-Key": "lo-1" },
      });
      expect(l2.status).toBe(409);
      expect(lockOnlyRuns).toBe(1);

      // 超大响应体 skip 与 error 策略
      const ls = await fetch(`${base}/v1/large-skip`, {
        method: "POST",
        headers: { "X-Idem-Key": "big-1" },
      });
      expect(ls.status).toBe(201);
      expect(((await ls.json()) as { data: string }).data.length).toBe(64);

      const le = await fetch(`${base}/v1/large-error`, {
        method: "POST",
        headers: { "X-Idem-Key": "big-2" },
      });
      expect(le.status).toBe(500);

      // SSE 响应不缓冲、正常输出
      const sseRes = await fetch(`${base}/v1/events`, {
        headers: { "X-Idem-Key": "sse-1" },
      });
      expect(sseRes.status).toBe(200);
      expect(await sseRes.text()).toContain("data: hello");

      // Redis 故障：fail-closed 返回 503，fail-open 放行
      fakeRedis.failNext(new Error("redis cluster down"));
      const closedRes = await fetch(`${base}/v1/lock-only`, {
        method: "POST",
        headers: { "X-Idem-Key": "err-closed" },
      });
      expect(closedRes.status).toBe(503);

      fakeRedis.failNext(new Error("redis cluster down"));
      const openRes = await fetch(`${base}/v1/fail-open`, {
        method: "POST",
        headers: { "X-Idem-Key": "err-open" },
      });
      expect(openRes.status).toBe(201);
      expect(await openRes.json()).toEqual({ open: true });
    } finally {
      await server.close();
      expect(fakeRedis.closed()).toBe(false);
    }
  });

  it("returns 503 when the completed record cannot be persisted and scopes keys by route template", async () => {
    const baseStore = new MemoryIdempotencyStore();
    const flakyStore: IdempotencyStore = {
      name: "flaky-complete",
      acquire: (input) => baseStore.acquire(input),
      complete: async (input) => {
        if (input.key.includes("boom")) throw new Error("redis write failed");
        if (input.key.includes("lost")) return false;
        return baseStore.complete(input);
      },
      release: (key, token) => baseStore.release(key, token),
      extend: (key, token, ttl) => baseStore.extend(key, token, ttl),
      get: (key) => baseStore.get(key),
      delete: (key) => baseStore.delete(key),
    };

    let boomRuns = 0;
    let lostRuns = 0;
    let payRuns = 0;

    @Injectable()
    @Controller("/v2")
    class FlakyCompleteController {
      @Post("/boom")
      @Idempotent()
      boom() {
        boomRuns += 1;
        return { ok: true };
      }

      @Post("/lost")
      @Idempotent()
      lost() {
        lostRuns += 1;
        return { ok: true };
      }

      @Post("/orders/:orderId/pay")
      @Idempotent({ key: () => "shared-key" })
      pay(ctx: HttpContext<{ orderId: string }>) {
        payRuns += 1;
        return { paid: ctx.params.orderId };
      }
    }

    const mod = defineModule({ providers: [FlakyCompleteController] });
    const idempotency = IdempotencyModule.forRoot({ store: flakyStore, lockTtl: 60_000 });
    const http = HttpModule.forRoot({
      imports: [idempotency],
      middleware: [IdempotencyMiddleware],
      server: { port: 0 },
    });

    const app = await HttpFactory.create(defineModule({ imports: [mod, idempotency, http] }));
    const server = await app.listen(0);
    const base = server.url!.replace(/\/$/, "");

    try {
      // complete() 存储异常：处理器已执行但记录未写入 => 必须 503，绝不能是 200
      const boom = await fetch(`${base}/v2/boom`, {
        method: "POST",
        headers: { "Idempotency-Key": "boom-1" },
      });
      expect(boom.status).toBe(503);
      expect(boomRuns).toBe(1);

      // 记录未持久化 => 锁仍持有，客户端重试不会重复执行
      const boomRetry = await fetch(`${base}/v2/boom`, {
        method: "POST",
        headers: { "Idempotency-Key": "boom-1" },
      });
      expect(boomRetry.status).toBe(409);
      expect(boomRuns).toBe(1);

      // complete() 返回 false（锁所有权丢失）=> 同样是 503
      const lost = await fetch(`${base}/v2/lost`, {
        method: "POST",
        headers: { "Idempotency-Key": "lost-1" },
      });
      expect(lost.status).toBe(503);
      expect(lostRuns).toBe(1);

      // 存储键按路由模板聚合（`ctx.path` 在 @sunxjs/http 中即路由模板，而非具体请求路径）
      const pay1 = await fetch(`${base}/v2/orders/1/pay`, { method: "POST" });
      expect(pay1.status).toBe(201);
      const sameResource = await fetch(`${base}/v2/orders/1/pay`, { method: "POST" });
      expect(sameResource.headers.get("idempotency-replayed")).toBe("true");
      const differentResource = await fetch(`${base}/v2/orders/2/pay`, { method: "POST" });
      expect(differentResource.status).toBe(422);
      expect(payRuns).toBe(1);
      expect((await baseStore.get("POST:/v2/orders/:orderId/pay:shared-key"))?.state).toBe(
        "completed",
      );
    } finally {
      await server.close();
    }
  });

  it("auto-mounts after auth (order 150 > 100), isolates keys per authenticated subject, and supports custom scope / scopeByAuth: false / autoMount: false", async () => {
    const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");
    const AUTH_SESSION_KEY = Symbol.for("sunx:auth:http:session");
    const order: string[] = [];
    let createRuns = 0;
    let sharedRuns = 0;
    let tenantRuns = 0;

    @Injectable()
    class MockAuthMiddleware {
      handle(ctx: HttpContext, next: () => Promise<Response>) {
        order.push("auth");
        const token = ctx.headers.get("authorization");
        if (!token) {
          throw new HttpError(401, "Unauthorized");
        }
        const subjectId = token.replace(/^Bearer\s+/i, "");
        ctx.set(AUTH_SESSION_KEY as never, { realm: "default", subjectId });
        return next();
      }
    }
    Object.defineProperty(MockAuthMiddleware, AUTO_MIDDLEWARE, {
      value: { enabled: true, order: 100 },
      enumerable: false,
    });

    @Injectable()
    @Controller("/secure")
    class SecureOrdersController {
      @Post("/orders")
      @Idempotent()
      create(ctx: HttpContext) {
        order.push("handler");
        createRuns += 1;
        const session = ctx.get(AUTH_SESSION_KEY as never) as { subjectId: string };
        return { owner: session.subjectId, seq: createRuns };
      }

      @Post("/shared")
      @Idempotent({ scopeByAuth: false })
      shared(ctx: HttpContext) {
        sharedRuns += 1;
        const session = ctx.get(AUTH_SESSION_KEY as never) as { subjectId: string };
        return { owner: session.subjectId, seq: sharedRuns };
      }

      @Post("/tenant")
      @Idempotent({ scope: (ctx) => ctx.headers.get("x-tenant-id") })
      tenant(ctx: HttpContext) {
        tenantRuns += 1;
        return { tenant: ctx.headers.get("x-tenant-id"), seq: tenantRuns };
      }
    }

    const store = new MemoryIdempotencyStore();
    // Notice: IdempotencyMiddleware is NOT passed in HttpModule.forRoot({ middleware: [...] }) — auto-mounted!
    const app = await HttpFactory.create(
      defineModule({
        name: "AutoMountAuthIdempotencyApp",
        imports: [
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          IdempotencyModule.forRoot({ store }),
        ],
        providers: [MockAuthMiddleware, SecureOrdersController],
      }),
      { logger: false },
    );

    try {
      await app.bootstrap();

      // 1. Unauthenticated request must fail with 401 BEFORE idempotency runs (even without Idempotency-Key)
      const unauth = await app.inject({ method: "POST", path: "/secure/orders" });
      expect(unauth.status).toBe(401);
      expect(createRuns).toBe(0);

      // Verify IdempotencyMiddleware compiles only onto @Idempotent routes (zero overhead elsewhere)
      const idempMw = app.get(IdempotencyMiddleware);
      const ordersRoute = app.server.routes.find((r) => r.path === "/secure/orders")!;
      expect(idempMw.matchRoute(ordersRoute)).toBe(true);
      expect(idempMw.matchRoute({ ...ordersRoute, metadata: new Map() as never })).toBe(false);

      // 2. User A creates order with Idempotency-Key "same-key"
      const userA1 = await app.inject({
        method: "POST",
        path: "/secure/orders",
        headers: { authorization: "Bearer alice", "Idempotency-Key": "same-key" },
        json: { item: "book" },
      });
      expect(userA1.status).toBe(201);
      expect(await userA1.json()).toEqual({ owner: "alice", seq: 1 });

      // 3. User A replays same key -> replayed from cache
      const userA2 = await app.inject({
        method: "POST",
        path: "/secure/orders",
        headers: { authorization: "Bearer alice", "Idempotency-Key": "same-key" },
        json: { item: "book" },
      });
      expect(userA2.status).toBe(201);
      expect(userA2.headers.get("idempotency-replayed")).toBe("true");
      expect(await userA2.json()).toEqual({ owner: "alice", seq: 1 });

      // 4. User B uses the EXACT SAME Idempotency-Key -> isolated! Must NOT receive alice's response!
      const userB1 = await app.inject({
        method: "POST",
        path: "/secure/orders",
        headers: { authorization: "Bearer bob", "Idempotency-Key": "same-key" },
        json: { item: "laptop" },
      });
      expect(userB1.status).toBe(201);
      expect(userB1.headers.get("idempotency-replayed")).toBeNull();
      expect(await userB1.json()).toEqual({ owner: "bob", seq: 2 });
      expect(createRuns).toBe(2);

      // 5. scopeByAuth: false opts out of auth isolation
      const sharedA = await app.inject({
        method: "POST",
        path: "/secure/shared",
        headers: { authorization: "Bearer alice", "Idempotency-Key": "shared-k" },
        json: { x: 1 },
      });
      expect(await sharedA.json()).toEqual({ owner: "alice", seq: 1 });
      const sharedB = await app.inject({
        method: "POST",
        path: "/secure/shared",
        headers: { authorization: "Bearer bob", "Idempotency-Key": "shared-k" },
        json: { x: 1 },
      });
      expect(sharedB.headers.get("idempotency-replayed")).toBe("true");
      expect(await sharedB.json()).toEqual({ owner: "alice", seq: 1 });
      expect(sharedRuns).toBe(1);

      // 6. Custom scope(ctx) isolates by tenant header
      const t1 = await app.inject({
        method: "POST",
        path: "/secure/tenant",
        headers: { authorization: "Bearer alice", "x-tenant-id": "t1", "Idempotency-Key": "tk" },
        json: { x: 1 },
      });
      const t2 = await app.inject({
        method: "POST",
        path: "/secure/tenant",
        headers: { authorization: "Bearer alice", "x-tenant-id": "t2", "Idempotency-Key": "tk" },
        json: { x: 1 },
      });
      expect(await t1.json()).toEqual({ tenant: "t1", seq: 1 });
      expect(await t2.json()).toEqual({ tenant: "t2", seq: 2 });
      expect(tenantRuns).toBe(2);
    } finally {
      await app.close();
    }

    // 7. autoMount: false disables automatic mounting so startup rejects missing middleware
    const disabledApp = await HttpFactory.create(
      defineModule({
        name: "DisabledAutoMountApp",
        imports: [
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          IdempotencyModule.forRoot({ autoMount: false }),
        ],
        providers: [SecureOrdersController],
      }),
      { logger: false },
    );
    try {
      await expect(disabledApp.bootstrap()).rejects.toThrow(/IdempotencyMiddleware/);
    } finally {
      await disabledApp.close();
    }
  });
});
