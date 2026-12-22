import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import * as fc from "fast-check";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpApp,
  type HttpContext,
  type MiddlewareInput,
} from "@sunxjs/http";
import { csrf } from "../index.ts";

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

  @Post("/items")
  async create(ctx: HttpContext) {
    const text = await ctx.req.text();
    return { created: true, size: text.length };
  }
}

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "CsrfTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

test("csrf rejects unknown or invalid options at configuration time", () => {
  expect(() => csrf(null as never)).toThrow(HttpDefinitionError);
  expect(() => csrf({ typo: true } as never)).toThrow(/unknown option "typo"/i);
  expect(() => csrf({ doubleSubmit: { cookieName: " " } })).toThrow(HttpDefinitionError);
});

test("csrf protects unsafe methods via Sec-Fetch-Site, Origin/Referer, trustedOrigins, and double-submit cookies", async () => {
  const app = await makeApp([
    csrf({
      trustedOrigins: ["https://trusted.test", /^https:\/\/.*\.partner\.test$/g],
      skip: (ctx) => ctx.headers.get("x-webhook") === "1",
    }),
  ]);

  expect((await app.inject({ method: "GET", path: "/api/hello" })).status).toBe(200);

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
        headers: { host: "app.test:80", origin: "http://app.test" },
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
        headers: { host: "app.test", origin: "null", referer: "http://app.test/form" },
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

  const noOrigin = await appStrict.inject({
    method: "POST",
    path: "/api/items",
    headers: { cookie: `xsrf=${token}`, "x-xsrf": token },
  });
  expect(noOrigin.status).toBe(403);
  expect(await noOrigin.json()).toEqual({ statusCode: 403, message: "Bad CSRF token" });

  expect(
    (
      await appStrict.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "same-site", cookie: `xsrf=${token}`, "x-xsrf": token },
      })
    ).status,
  ).toBe(201);

  expect(
    (
      await appStrict.inject({
        method: "POST",
        path: "/api/items",
        headers: { "sec-fetch-site": "same-origin", cookie: `xsrf=${token}`, "x-xsrf": "wrong" },
      })
    ).status,
  ).toBe(403);
});

test("csrf resists mixed-case HTTP method bypass across arbitrary casing", async () => {
  const app = await makeApp([csrf({ requireOrigin: true })]);
  const methodCase = (base: string) =>
    fc.array(fc.boolean(), { minLength: base.length, maxLength: base.length }).map((flags) =>
      base
        .split("")
        .map((ch, i) => (flags[i] ? ch.toUpperCase() : ch.toLowerCase()))
        .join(""),
    );

  await fc.assert(
    fc.asyncProperty(methodCase("POST"), async (p) => {
      const mkReq = (headers?: Record<string, string>) => {
        const req = new Request("http://localhost/api/items", {
          method: "POST",
          headers,
        });
        Object.defineProperty(req, "method", { value: p, configurable: true });
        return req;
      };
      expect((await app.server.fetch(mkReq())).status).toBe(403);
      expect((await app.server.fetch(mkReq({ origin: "http://localhost" }))).status).toBe(201);
    }),
    { numRuns: 20 },
  );
});
