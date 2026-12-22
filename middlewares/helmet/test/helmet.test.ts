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
import { helmet, securityHeaders } from "../index.ts";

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

  @Get("/custom-frame")
  customFrame() {
    return new Response("frame", { headers: { "x-frame-options": "SAMEORIGIN" } });
  }
}

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "HelmetTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

test("helmet exports securityHeaders alias and rejects invalid options", () => {
  expect(securityHeaders).toBe(helmet);
  expect(() => helmet(null as never)).toThrow(HttpDefinitionError);
  expect(() => helmet({ typo: true } as never)).toThrow(/unknown option "typo"/i);
  expect(() => helmet({ hsts: { maxAge: -10 } })).toThrow(HttpDefinitionError);
});

test("helmet applies sensible defaults, supports hsts/csp/overrides, and preserves handler headers", async () => {
  const app = await makeApp([
    helmet({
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

  const custom = await app.inject("/api/custom-frame");
  expect(custom.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(custom.headers.get("x-content-type-options")).toBe("nosniff");

  const appMin = await makeApp([
    helmet({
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
});
