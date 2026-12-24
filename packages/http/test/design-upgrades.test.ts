import { expect, test } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  defineRouteSchemas,
  extractJsonSchema,
  Get,
  HttpError,
  HttpFactory,
  HttpModule,
  Post,
  registerJsonSchemaConverter,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type RouteContext,
  type StandardSchemaV1,
} from "../index.ts";
import { parseQuery, RequestContext } from "../src/context/index.ts";
import { parseQueryRecord } from "../src/validation/index.ts";

const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

test("DRY defineRouteSchemas with path + single-arg @Get + non-mutating raw fields and valid", async () => {
  const userRoute = defineRouteSchemas({
    path: "/users/:id",
    params: createSchemaAdapter<{ userId: number }>((raw) => {
      const id = Number((raw as { id: string }).id);
      return Number.isInteger(id) ? { value: { userId: id } } : { issues: [{ message: "bad id" }] };
    }),
    query: createSchemaAdapter<{ page: number }>((raw) => ({
      value: { page: Number((raw as { page?: string }).page ?? "1") },
    })),
    headers: createSchemaAdapter<{ token: string }>((raw) => ({
      value: { token: String((raw as { "x-token"?: string })["x-token"] ?? "") },
    })),
  });

  @Controller("/api")
  class UsersController {
    @Get(userRoute)
    read(input: {
      params: { userId: number };
      query: { page: number };
      headers: { token: string };
      rawParams: Readonly<Record<string, string>>;
      searchParams: URLSearchParams;
      requestHeaders: Headers;
      valid: { params: { userId: number }; query: { page: number }; headers: { token: string } };
    }) {
      return {
        params: input.params,
        rawId: input.rawParams.id,
        query: input.query,
        rawPage: input.searchParams.get("page"),
        headerToken: input.headers.token,
        rawHeader: input.requestHeaders.get("x-token"),
        validParams: input.valid.params,
      };
    }

    @Get("/plain/:slug")
    plain(ctx: RouteContext<"/plain/:slug">) {
      return { slug: ctx.params.slug, rawSlug: ctx.rawParams.slug };
    }
  }

  const app = await HttpFactory.create(
    defineModule({
      imports: [HttpModule.forRoot({ controllers: [UsersController] })],
      providers: [UsersController],
    }),
    { autoBootstrap: true },
  );
  try {
    expect(app.server.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      "GET /api/plain/:slug",
      "GET /api/users/:id",
    ]);
    const res = await app.inject({
      path: "/api/users/42?page=3",
      headers: { "x-token": "abc" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      params: { userId: 42 },
      rawId: "42",
      query: { page: 3 },
      rawPage: "3",
      headerToken: "abc",
      rawHeader: "abc",
      validParams: { userId: 42 },
    });

    const plainRes = await app.inject("/api/plain/hello");
    expect(await plainRes.json()).toEqual({ slug: "hello", rawSlug: "hello" });
  } finally {
    await app.close();
  }
});

test("auto-middleware ordering, deduplication, and telemetry attach work before bootstrap()", async () => {
  const order: string[] = [];

  @Injectable()
  class AutoAuth implements HttpMiddleware {
    static readonly [AUTO_MIDDLEWARE] = { enabled: true, order: 100 };
    async handle(_ctx: HttpContext, next: HttpNext) {
      order.push("auth:in");
      const res = await next();
      order.push("auth:out");
      return res;
    }
  }

  @Injectable()
  class AutoRpc implements HttpMiddleware {
    static readonly [AUTO_MIDDLEWARE] = { enabled: true, order: 200 };
    async handle(_ctx: HttpContext, next: HttpNext) {
      order.push("rpc:in");
      const res = await next();
      order.push("rpc:out");
      return res;
    }
  }

  @Injectable()
  class DisabledAuto implements HttpMiddleware {
    static readonly [AUTO_MIDDLEWARE] = { enabled: true, order: 150 };
    constructor() {
      Object.defineProperty(this, AUTO_MIDDLEWARE, { value: { enabled: false, order: 150 } });
    }
    async handle(_ctx: HttpContext, next: HttpNext) {
      order.push("disabled");
      return next();
    }
  }

  @Controller()
  class PingController {
    @Get("/ping")
    ping() {
      order.push("handler");
      return { ok: true };
    }
  }

  const app = await HttpFactory.create(
    defineModule({
      imports: [
        HttpModule.forRoot({
          controllers: [PingController],
          middleware: [
            async (_ctx, next) => {
              order.push("explicit:in");
              const res = await next();
              order.push("explicit:out");
              return res;
            },
          ],
        }),
      ],
      providers: [AutoRpc, AutoAuth, DisabledAuto, PingController],
    }),
  );
  try {
    const source = { id: "obs" };
    const serverWithAttach = app.server as typeof app.server & {
      [TELEMETRY_ATTACH](mw: HttpMiddleware): void;
    };
    const mkTel = (): HttpMiddleware & { [TELEMETRY_SOURCE]: unknown } => ({
      [TELEMETRY_SOURCE]: source,
      async handle(_ctx, next) {
        order.push("tel:in");
        const res = await next();
        order.push("tel:out");
        return res;
      },
    });
    serverWithAttach[TELEMETRY_ATTACH](mkTel());
    serverWithAttach[TELEMETRY_ATTACH](mkTel());

    await app.bootstrap();
    await app.bootstrap(); // idempotent
    expect(app.server.port).toBeUndefined();

    const res = await app.inject("/ping");
    expect(res.status).toBe(200);
    expect(order).toEqual([
      "tel:in",
      "explicit:in",
      "auth:in",
      "rpc:in",
      "handler",
      "rpc:out",
      "auth:out",
      "explicit:out",
      "tel:out",
    ]);
  } finally {
    await app.close();
  }
});

test("extractJsonSchema supports input/output preference, vendor registry, and toJSONSchema fallback", () => {
  const dualSchema: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "custom-dual",
      validate: (v) => ({ value: v }),
      jsonSchema: {
        input: () => ({ type: "string", description: "in" }),
        output: () => ({ type: "number", description: "out" }),
      },
    },
  };
  expect(extractJsonSchema(dualSchema, "input")).toEqual({ type: "string", description: "in" });
  expect(extractJsonSchema(dualSchema, "output")).toEqual({ type: "number", description: "out" });

  const vendorSchema: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "my-test-vendor",
      validate: (v) => ({ value: v }),
    },
  };
  const unregister = registerJsonSchemaConverter("my-test-vendor", (_s, target) => ({
    type: target === "output" ? "boolean" : "integer",
  }));
  try {
    expect(extractJsonSchema(vendorSchema, "input")).toEqual({ type: "integer" });
    expect(extractJsonSchema(vendorSchema, "output")).toEqual({ type: "boolean" });
  } finally {
    unregister();
  }
  expect(extractJsonSchema(vendorSchema, "input")).toBeUndefined();

  const nativeSchema = {
    "~standard": {
      version: 1 as const,
      vendor: "native-to-json",
      validate: (v: unknown) => ({ value: v }),
    },
    toJSONSchema: () => ({ type: "object", properties: { id: { type: "string" } } }),
  };
  expect(extractJsonSchema(nativeSchema, "output")).toEqual({
    type: "object",
    properties: { id: { type: "string" } },
  });
});

test("parseQueryRecord, zero-clone JSON decodeBody, single-slot onAbort, and sync-first built-in middlewares preserve exact contracts", async () => {
  const urls = [
    "http://localhost/items",
    "http://localhost/items?",
    "http://localhost/items?#frag",
    "http://localhost/items?a=1&b=hello+world&a=2&empty=&flag",
    "http://localhost/items?msg=hello%20world&utf8=%E4%BD%A0%E5%A5%BD&bad=%ZZ&dup=x&dup=y#sec",
  ];
  for (const url of urls) {
    const expected: Record<string, unknown> = Object.create(null);
    for (const [k, v] of parseQuery(url)) {
      const cur = expected[k];
      if (cur === undefined) expected[k] = v;
      else if (Array.isArray(cur)) cur.push(v);
      else expected[k] = [cur, v];
    }
    expect(parseQueryRecord(url)).toEqual(expected);
  }

  // Single-slot onAbort -> multi-listener Set upgrade, unsubscribe, and fastClose()
  const ac = new AbortController();
  const req = new Request("http://localhost/abort-check", { signal: ac.signal });
  const ctx = new RequestContext(req as never, {
    method: "GET",
    path: "/abort-check",
    controller: "Test",
    handler: "h",
    module: "Root",
    metadata: new Map() as never,
    sse: false,
  });
  const fired: string[] = [];
  const u1 = ctx.onAbort((r) => fired.push(`1:${String(r)}`));
  u1();
  expect(ctx.fastClose()).toBe(true);

  const ctx2 = new RequestContext(req as never, ctx.route);
  const s1 = ctx2.onAbort((r) => fired.push(`a:${String(r)}`));
  const s2 = ctx2.onAbort((r) => fired.push(`b:${String(r)}`));
  s1();
  ac.abort("boom");
  expect(fired).toEqual(["b:boom"]);
  s2();

  const payloadSchema = defineRouteSchemas({
    path: "/echo",
    body: createSchemaAdapter<{ name?: string } | undefined>((v) => ({
      value: v as { name?: string } | undefined,
    })),
  });
  const rawPreservedSchema = defineRouteSchemas({
    path: "/echo-raw",
    preserveRawBody: true,
    body: createSchemaAdapter<{ name: string }>((v) =>
      v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string"
        ? { value: { name: (v as { name: string }).name } }
        : { issues: [{ message: "name required" }] },
    ),
  });

  @Controller("/perf")
  class PerfController {
    @Post(payloadSchema)
    echo(input: { body: { name?: string } | undefined }) {
      return { body: input.body ?? null };
    }

    @Post(rawPreservedSchema)
    async echoRaw(input: HttpContext & { body: { name: string } }) {
      return { parsed: input.body.name, raw: await input.request.text() };
    }
  }

  const inlineBodyLimit: HttpMiddleware = {
    name: "test:body-limit",
    captureTransportBodyLength: true,
    async handle(c, proceed) {
      if (c.transportBodyLength !== undefined) {
        if (c.transportBodyLength > 128) throw new HttpError(413, "Request body exceeds limit");
        return proceed();
      }
      const cl = c.headers.get("content-length");
      if (cl !== null && Number(cl) > 128) {
        throw new HttpError(413, "Request body exceeds limit");
      }
      if (c.request.body !== null && !c.request.bodyUsed) {
        const buf = await c.request.clone().arrayBuffer();
        if (buf.byteLength > 128) throw new HttpError(413, "Request body exceeds limit");
      }
      return proceed();
    },
  };
  const inlineHeaders: HttpMiddleware<false> = {
    handle(_c, next) {
      return next().then((res) => {
        res.headers.set("access-control-allow-origin", "*");
        res.headers.set("x-content-type-options", "nosniff");
        res.headers.set("ratelimit-limit", "5");
        return res;
      });
    },
  };

  const app = await HttpFactory.create(
    defineModule({
      imports: [
        HttpModule.forRoot({
          controllers: [PerfController],
          middleware: [inlineHeaders, inlineBodyLimit],
        }),
      ],
      providers: [PerfController],
    }),
    { autoBootstrap: true },
  );
  try {
    const okRes = await app.inject({
      method: "POST",
      path: "/perf/echo",
      headers: { "content-type": "application/json" },
      body: '{"name":"sunx"}',
    });
    expect(okRes.status).toBe(201);
    expect(okRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRes.headers.get("ratelimit-limit")).toBe("5");
    expect(await okRes.json()).toEqual({ body: { name: "sunx" } });

    const blankRes = await app.inject({
      method: "POST",
      path: "/perf/echo",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "   \n\t  ",
    });
    expect(blankRes.status).toBe(201);
    expect(await blankRes.json()).toEqual({ body: null });

    const badJsonRes = await app.inject({
      method: "POST",
      path: "/perf/echo",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    expect(badJsonRes.status).toBe(400);

    const rawRes = await app.inject({
      method: "POST",
      path: "/perf/echo-raw",
      headers: { "content-type": "application/json" },
      body: '{"name":"kept"}',
    });
    expect(rawRes.status).toBe(201);
    expect(await rawRes.json()).toEqual({ parsed: "kept", raw: '{"name":"kept"}' });

    const tooLargeRes = await app.inject({
      method: "POST",
      path: "/perf/echo",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x".repeat(200) }),
    });
    expect(tooLargeRes.status).toBe(413);
  } finally {
    await app.close();
  }
});
