import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpApp,
  type MiddlewareInput,
} from "@sunxjs/http";
import { MemoryRateLimitStore, rateLimit, type RateLimitStore } from "../index.ts";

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

@Controller("/api")
class SampleController {
  @Get("/hello")
  hello() {
    return { message: "hello" };
  }
}

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "RateLimitTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

test("rateLimit rejects invalid options at configuration time", () => {
  expect(() => rateLimit(null as never)).toThrow(HttpDefinitionError);
  expect(() => rateLimit({ limit: 10, typo: true } as never)).toThrow(/unknown option "typo"/i);
  expect(() => rateLimit({ limit: 0 })).toThrow(HttpDefinitionError);
  expect(() => rateLimit({ limit: 10, windowMs: -1 })).toThrow(HttpDefinitionError);
  expect(() => rateLimit({ limit: 10, maxEntries: 0 })).toThrow(HttpDefinitionError);
});

test("rateLimit enforces window limits with standard headers, TooManyRequestsError 429, eviction, skip, and pluggable store", async () => {
  const app = await makeApp([
    rateLimit({
      limit: 2,
      windowMs: 60,
      maxEntries: 2,
      skip: (ctx) => ctx.headers.get("x-bypass") === "1",
    }),
  ]);

  const skipped = await app.inject({
    path: "/api/hello",
    headers: { "x-bypass": "1" },
    remoteAddress: "1.1.1.1",
  });
  expect(skipped.status).toBe(200);
  expect(skipped.headers.get("ratelimit-limit")).toBeNull();

  const r1 = await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" });
  expect(r1.status).toBe(200);
  expect(r1.headers.get("ratelimit-limit")).toBe("2");
  expect(r1.headers.get("ratelimit-remaining")).toBe("1");
  expect(Number(r1.headers.get("ratelimit-reset"))).toBeGreaterThanOrEqual(0);

  const r2 = await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" });
  expect(r2.status).toBe(200);
  expect(r2.headers.get("ratelimit-remaining")).toBe("0");

  const r3 = await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" });
  expect(r3.status).toBe(429);
  expect(await r3.json()).toEqual({ statusCode: 429, message: "Too Many Requests" });
  expect(r3.headers.get("ratelimit-limit")).toBe("2");
  expect(r3.headers.get("ratelimit-remaining")).toBe("0");
  expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

  expect((await app.inject({ path: "/api/hello", remoteAddress: "2.2.2.2" })).status).toBe(200);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "3.3.3.3" })).status).toBe(200);

  await Bun.sleep(75);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "1.1.1.1" })).status).toBe(200);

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
});

test("MemoryRateLimitStore refreshes LRU order on hit and evicts least-recently-used key instead of global 429", async () => {
  const store = new MemoryRateLimitStore(2, 60_000);
  const app = await makeApp([rateLimit({ limit: 2, windowMs: 60_000, store })]);

  expect((await app.inject({ path: "/api/hello", remoteAddress: "10.0.0.1" })).status).toBe(200);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "10.0.0.2" })).status).toBe(200);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "10.0.0.1" })).status).toBe(200);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "10.0.0.3" })).status).toBe(200);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "10.0.0.1" })).status).toBe(429);
  expect((await app.inject({ path: "/api/hello", remoteAddress: "10.0.0.2" })).status).toBe(200);
  store.dispose();
  expect(store.size).toBe(0);
});
