import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpApp,
  type MiddlewareInput,
} from "@sunxjs/http";
import { cors } from "../index.ts";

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
  create() {
    return { created: true };
  }

  @Get("/redirect")
  redirectResp() {
    return Response.redirect("https://example.com/target", 302);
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

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "CorsTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

test("cors rejects unknown or invalid options at configuration time", () => {
  expect(() => cors(null as never)).toThrow(HttpDefinitionError);
  expect(() => cors({ typo: true } as never)).toThrow(/unknown option "typo"/i);
  expect(() => cors({ maxAge: -1 })).toThrow(HttpDefinitionError);
  expect(() => cors({ optionsSuccessStatus: 400 })).toThrow(HttpDefinitionError);
});

test("cors supports wildcard, credentials reflection, string/array/RegExp/function origins, preflight, and immutable responses", async () => {
  const app1 = await makeApp([cors({ exposedHeaders: ["X-Total-Count"], maxAge: 600 })]);
  const r1 = await app1.inject({ path: "/api/hello", headers: { origin: "https://a.test" } });
  expect(r1.headers.get("access-control-allow-origin")).toBe("*");
  expect(r1.headers.get("access-control-expose-headers")).toBe("X-Total-Count");

  const locked = await app1.inject({
    path: "/api/immutable-headers",
    headers: { origin: "https://a.test" },
  });
  expect(locked.status).toBe(200);
  expect(locked.headers.get("access-control-allow-origin")).toBe("*");
  expect(await locked.text()).toBe("locked");

  const redir = await app1.inject({ path: "/api/redirect", headers: { origin: "https://a.test" } });
  expect(redir.status).toBe(302);
  expect(redir.headers.get("access-control-allow-origin")).toBe("*");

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
});

test("cors handles live Bun.serve OPTIONS preflight on unmatched verb routes", async () => {
  const feature = defineModule({ name: "CorsLive", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [cors({ origin: "https://browser.test", methods: ["GET", "POST"] })],
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
    }),
  );
  apps.push(app);
  const server = await app.listen();
  const base = server.url!.replace(/\/$/, "");

  const preflight = await fetch(`${base}/api/hello`, {
    method: "OPTIONS",
    headers: {
      origin: "https://browser.test",
      "access-control-request-method": "GET",
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://browser.test");
});
