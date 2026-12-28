import { afterEach, describe, expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import { createLogger, type Logger } from "@sunxjs/core";
import { z } from "zod";
import {
  Controller,
  createSchemaAdapter,
  defineController,
  defineRouteSchemas,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  ManagedStream,
  Middleware,
  Post,
  SseStream,
  type ControllerRouteBuilder,
  type HttpApp,
  type HttpHandler,
  type HttpMethod,
  type HttpMiddlewareFn,
  type RouteContext,
  type StandardSchemaV1,
} from "../index.ts";
import { typebox } from "../src/validation/typebox.ts";

const apps: HttpApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* ignore */
    }
  }
});

const PublicUser = typebox(
  Type.Object({
    id: Type.String(),
    name: Type.String(),
    age: Type.Number(),
    active: Type.Boolean(),
    nickname: Type.Union([Type.String(), Type.Null()]),
    tags: Type.Array(
      Type.Object({
        label: Type.String(),
      }),
    ),
  }),
);

describe("Response Schema runtime projection, validation, and fast serialization", () => {
  test("default responseMode 'strip' strips undeclared sensitive fields across Tier 1, Tier 2, Tier 3, inject and live TCP", async () => {
    const traceHeader: HttpMiddlewareFn = async (ctx, next) => {
      const res = await next();
      res.headers.set("x-mw", "ran");
      return res;
    };

    const CreateUserBody = typebox(Type.Object({ name: Type.String() }));

    @Controller("/users")
    class UsersController {
      // Tier 1: zero-arg fast route (timeout: 0)
      @Get("/zero", { response: PublicUser })
      zero() {
        return {
          id: "u_1",
          name: 'Ada "Lovelace" \\ 数学家 🚀',
          age: 36,
          active: true,
          nickname: null,
          passwordHash: "$argon2id$secret",
          internalNotes: "do-not-expose",
          tags: [
            { label: "founder", internalTagId: 99 },
            { label: "vip", secretWeight: 100 },
          ],
        };
      }

      // Tier 2: context fast route (sync & async)
      @Get("/:id", { response: PublicUser })
      async byId(ctx: RouteContext<"/:id">) {
        await Promise.resolve();
        return {
          id: ctx.params.id,
          name: "Grace",
          age: 42,
          active: false,
          nickname: "Admiral",
          salt: "deadbeef",
          tags: [{ label: "compiler", hidden: true }],
        };
      }

      // Tier 3: middleware + input schema + response schema
      @Middleware(traceHeader)
      @Post("/", {
        body: CreateUserBody,
        response: PublicUser,
      })
      create(ctx: RouteContext<{ body: typeof CreateUserBody }>) {
        return {
          id: "u_new",
          name: ctx.body.name,
          age: 28,
          active: true,
          nickname: null,
          apiKeySecret: "sk_live_secret",
          tags: [],
        };
      }
    }

    const app = await HttpFactory.create({
      imports: [HttpModule.forRoot({ timeout: 0, server: { port: 0 } })],
      providers: [UsersController],
    });
    apps.push(app);
    const server = await app.listen();

    // 1. Verify Tier 1 (inject + live TCP)
    for (const res of [
      await app.inject("/users/zero"),
      await fetch(new URL("/users/zero", server.url)),
    ]) {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const body = await res.json();
      expect(body).toEqual({
        id: "u_1",
        name: 'Ada "Lovelace" \\ 数学家 🚀',
        age: 36,
        active: true,
        nickname: null,
        tags: [{ label: "founder" }, { label: "vip" }],
      });
      expect("passwordHash" in (body as object)).toBe(false);
      expect("internalNotes" in (body as object)).toBe(false);
    }

    // 2. Verify Tier 2 (inject + live TCP)
    for (const res of [
      await app.inject("/users/u_7"),
      await fetch(new URL("/users/u_7", server.url)),
    ]) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: "u_7",
        name: "Grace",
        age: 42,
        active: false,
        nickname: "Admiral",
        tags: [{ label: "compiler" }],
      });
    }

    // 3. Verify Tier 3 (POST 201 + middleware)
    const created = await fetch(new URL("/users", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Linus" }),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get("x-mw")).toBe("ran");
    expect(await created.json()).toEqual({
      id: "u_new",
      name: "Linus",
      age: 28,
      active: true,
      nickname: null,
      tags: [],
    });
  });

  test("handles $defs refs, allOf intersections, discriminated unions, Record additionalProperties, and toJSON/Date", async () => {
    const complexSchema = createSchemaAdapter((value) => ({ value }), {
      jsonSchema: {
        $defs: {
          AuditMeta: {
            type: "object",
            properties: {
              createdAt: { type: "string" },
            },
          },
        },
        allOf: [
          { $ref: "#/$defs/AuditMeta" },
          {
            type: "object",
            properties: {
              event: {
                anyOf: [
                  {
                    type: "object",
                    properties: {
                      kind: { const: "card" },
                      last4: { type: "string" },
                    },
                  },
                  {
                    type: "object",
                    properties: {
                      kind: { const: "bank" },
                      bankName: { type: "string" },
                    },
                  },
                ],
              },
              profiles: {
                type: "object",
                additionalProperties: {
                  type: "object",
                  properties: {
                    role: { type: "string" },
                  },
                },
              },
            },
          },
        ],
      },
    });

    @Controller("/complex")
    class ComplexController {
      @Get("/card", { response: complexSchema })
      card() {
        return {
          createdAt: new Date("2026-01-02T03:04:05.000Z"),
          secretAuditToken: "top-secret",
          event: {
            kind: "card",
            last4: "4242",
            cvv: "999",
            bankName: "should-be-stripped-for-card-branch",
          },
          profiles: {
            alice: { role: "admin", passwordHash: "hidden1" },
            bob: { role: "member", passwordHash: "hidden2" },
          },
        };
      }
    }

    const app = await HttpFactory.create({
      imports: [HttpModule.forRoot()],
      providers: [ComplexController],
    });
    apps.push(app);

    const res = await app.inject("/complex/card");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      createdAt: "2026-01-02T03:04:05.000Z",
      event: { kind: "card", last4: "4242" },
      profiles: {
        alice: { role: "admin" },
        bob: { role: "member" },
      },
    });
  });

  test("supports status-code response maps and responseMode 'validate' (sync & async) and 'none'", async () => {
    const hiddenErrors: string[] = [];
    const baseLogger = createLogger({ level: "silent" });
    const spyLogger: Logger = {
      ...baseLogger,
      level: "error",
      child: () => spyLogger,
      error(msg, _err, ctx) {
        if (ctx?.event === "http.error.hidden") hiddenErrors.push(msg);
      },
    };

    const AsyncStrictSchema: StandardSchemaV1<unknown, { id: string; tag: string }> = {
      "~standard": {
        version: 1,
        vendor: "async-test",
        async validate(value) {
          await Promise.resolve();
          if (
            typeof value === "object" &&
            value !== null &&
            typeof (value as { id?: unknown }).id === "string"
          ) {
            return { value: { id: (value as { id: string }).id, tag: "transformed" } };
          }
          return { issues: [{ message: "id must be a string" }] };
        },
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: { id: { type: "string" }, tag: { type: "string" } },
          }),
          output: () => ({
            type: "object",
            properties: { id: { type: "string" }, tag: { type: "string" } },
          }),
        },
      },
    };

    let sawResponseSource = false;
    const ContextAwareAdapter = createSchemaAdapter(
      (value, ctx) => {
        if (ctx.source === "response") sawResponseSource = true;
        if (typeof value === "object" && value !== null && "ok" in value && value.ok === true) {
          return { value: { ok: true } };
        }
        return { issues: [{ message: "expected ok: true" }] };
      },
      { jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } } },
    );

    @Controller("/modes")
    class ModesController {
      @Get("/async-valid", { response: AsyncStrictSchema, responseMode: "validate" })
      asyncValid() {
        return { id: "123", extraSecret: "stripped" };
      }

      @Get("/async-invalid", { response: AsyncStrictSchema, responseMode: "validate" })
      asyncInvalid() {
        return { id: 999, internalLeak: "sensitive-db-state" };
      }

      @Get("/adapter-check", { response: ContextAwareAdapter, responseMode: "validate" })
      adapterCheck() {
        return { ok: true, secret: 1 };
      }

      @Get("/status-map-200", {
        status: 200,
        response: {
          200: typebox(Type.Object({ v200: Type.String() })),
          201: typebox(Type.Object({ v201: Type.String() })),
        },
      })
      map200() {
        return { v200: "hit", v201: "stripped", secret: "stripped" };
      }

      @Get("/status-map-unmapped", {
        status: 202,
        response: {
          200: typebox(Type.Object({ v200: Type.String() })),
        },
      })
      mapUnmapped() {
        return { accepted: true, untouched: 1 };
      }

      @Get("/none-override", {
        response: typebox(Type.Object({ ok: Type.Boolean() })),
        responseMode: "none",
      })
      noneOverride() {
        return { ok: true, preservedExtra: "yes" };
      }
    }

    const app = await HttpFactory.create(
      {
        imports: [HttpModule.forRoot({ responseMode: "strip" })],
        providers: [ModesController],
      },
      { logger: spyLogger },
    );
    apps.push(app);

    const okAsync = await app.inject("/modes/async-valid");
    expect(okAsync.status).toBe(200);
    expect(await okAsync.json()).toEqual({ id: "123", tag: "transformed" });

    const badAsync = await app.inject("/modes/async-invalid");
    expect(badAsync.status).toBe(500);
    const badPayload = await badAsync.json();
    expect(badPayload).toEqual({ statusCode: 500, message: "Internal Server Error" });
    expect(JSON.stringify(badPayload)).not.toContain("sensitive-db-state");
    expect(hiddenErrors.length).toBe(1);

    const adapterRes = await app.inject("/modes/adapter-check");
    expect(adapterRes.status).toBe(200);
    expect(await adapterRes.json()).toEqual({ ok: true });
    expect(sawResponseSource).toBe(true);

    const m200 = await app.inject("/modes/status-map-200");
    expect(m200.status).toBe(200);
    expect(await m200.json()).toEqual({ v200: "hit" });

    const m202 = await app.inject("/modes/status-map-unmapped");
    expect(m202.status).toBe(202);
    expect(await m202.json()).toEqual({ accepted: true, untouched: 1 });

    const noneRes = await app.inject("/modes/none-override");
    expect(noneRes.status).toBe(200);
    expect(await noneRes.json()).toEqual({ ok: true, preservedExtra: "yes" });
  });

  test("explicit validate checks the handler's schema input before response transforms", async () => {
    const response = z.object({ count: z.string().transform(Number) });
    const checked = defineRouteSchemas({ response, responseMode: "validate" });
    const read: HttpHandler<typeof checked, "/:id"> = (ctx) => ({ count: ctx.params.id });
    const Routes = defineController("/counts", (r) => {
      r.get("/:id", checked, read);
      r.route("GET", { path: "/async/:id", ...checked }, async (ctx) => ({ count: ctx.params.id }));
    });
    await using app = await HttpFactory.create({
      imports: [HttpModule.forRoot()],
      providers: [Routes],
    });
    for (const path of ["/counts/42", "/counts/async/42"]) {
      expect(await (await app.inject(path)).json()).toEqual({ count: 42 });
    }

    const _typeChecks = (r: ControllerRouteBuilder) => {
      // @ts-expect-error The output type cannot replace the validator input.
      r.get("/bad", { response, responseMode: "validate" }, () => ({ count: 42 }));
      // @ts-expect-error Single-options verbs also check async handlers.
      r.post({ path: "/bad", ...checked }, async () => ({ count: 42 }));
      // @ts-expect-error Explicit routes require count.
      r.route("GET", { path: "/bad", ...checked }, () => ({}));
      // @ts-expect-error Explicit routes check resolved promises.
      r.route("PUT", "/bad", checked, async () => ({ count: 42 }));
      const reusable: HttpHandler<typeof checked> = () => ({ count: "42" });
      r.get("/ok", checked, reusable);
      r.get("/mapped", { ...checked, response: { 200: response } }, reusable);
      r.route("GET", { path: "/ok", ...checked }, reusable);
      const broad: HttpHandler = () => ({ count: 42 });
      // @ts-expect-error A pre-typed handler must not widen the route options.
      r.get("/bad", checked, broad);
      // @ts-expect-error HttpHandler checks ordinary results.
      const sync: HttpHandler<typeof checked> = () => ({ count: 42 });
      // @ts-expect-error HttpHandler checks resolved results.
      const asyncHandler: HttpHandler<typeof checked> = async () => ({ count: 42 });
      class Methods {
        // @ts-expect-error Decorators check ordinary results.
        @Get("/bad", checked)
        bad() {
          return { count: 42 };
        }
        // @ts-expect-error The object overload checks async results.
        @Post({ path: "/bad", ...checked })
        async badAsync() {
          return { count: 42 };
        }
        @Get("/ok", checked)
        async ok() {
          return { count: "42" };
        }
      }
      void [sync, asyncHandler, Methods];

      r.get("/raw", checked, (ctx) => ctx.json({ other: true }));
      r.get("/stream", checked, () => new SseStream());
      r.sse("/events", checked, async function* () {
        yield { data: 1 };
      });
      r.get("/empty", checked, () => null);
      r.get("/missing", checked, async () => undefined);
      // @ts-expect-error An explicit 200 validates null instead of switching to an implicit 204.
      r.get("/null", { ...checked, status: 200 }, () => null);
      // @ts-expect-error An explicit 201 validates the resolved value.
      r.post("/undefined", { ...checked, status: 201 }, async () => undefined);
      r.get("/nullable", { ...checked, status: 200, response: response.nullable() }, () => null);
      for (const status of [204, 205, 304] as const) {
        r.get("/ignored", { ...checked, status }, () => ({ ignored: true }));
      }
      // @ts-expect-error GET selects the 200 schema even in a single-entry map.
      r.get("/map", { ...checked, response: { 200: response } }, () => ({ other: true }));
      r.get("/adapter", { ...checked, response: PublicUser }, () => ({ other: true }));
      r.get("/unknown", { ...checked, response: z.coerce.string() }, () => ({ other: true }));
      r.get("/default", { response }, () => ({ count: 42 }));
      r.get("/strip", { response, responseMode: "strip" }, () => ({ count: 42 }));
      r.get("/none", { response, responseMode: "none" }, () => ({ count: 42 }));
    };
    void _typeChecks;
  });

  test("validated response maps select one schema by explicit or method-default status", async () => {
    const response = {
      "200": z.object({ count: z.string().transform(Number) }),
      201: z.object({ created: z.string() }),
      202: z.object({ job: z.string() }),
      400: z.object({ error: z.string() }),
    };
    const mapped = defineRouteSchemas({ response, responseMode: "validate" });
    const accepted = defineRouteSchemas({ ...mapped, status: 202 });
    const submit: HttpHandler<typeof accepted, "/:id"> = (ctx) => ({ job: ctx.params.id });
    const Routes = defineController("/mapped", (r) => {
      r.get("/:id", mapped, (ctx) => ({ count: ctx.params.id }));
      r.post({ path: "/", ...mapped }, async () => ({ created: "new" }));
      r.route("POST", { path: "/:id", ...accepted }, submit);
    });
    await using app = await HttpFactory.create({
      imports: [HttpModule.forRoot()],
      providers: [Routes],
    });
    for (const [method, path, status, body] of [
      ["GET", "/mapped/42", 200, { count: 42 }],
      ["POST", "/mapped", 201, { created: "new" }],
      ["POST", "/mapped/42", 202, { job: "42" }],
    ] as const) {
      const res = await app.inject({ path, method });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
    }

    const _typeChecks = (r: ControllerRouteBuilder, method: HttpMethod, status: number) => {
      const error = () => ({ error: "bad" });
      // @ts-expect-error The 400 schema is not an alternative GET result.
      r.get({ path: "/bad", ...mapped }, error);
      // @ts-expect-error The quoted 200 schema consumes a string, not its transformed output.
      r.put("/bad", mapped, () => ({ count: 42 }));
      // @ts-expect-error POST selects 201, not 200.
      r.post("/bad", mapped, async () => ({ count: "1" }));
      const implicit = { ...mapped, status: undefined };
      r.post("/ok", implicit, () => ({ created: "1" }));
      // @ts-expect-error An undefined status still selects 201 on POST.
      r.post("/bad", implicit, error);
      // @ts-expect-error Standalone handlers use the same fallback.
      const wrongDefault: HttpHandler<typeof implicit, "/", "POST"> = error;
      void wrongDefault;
      // @ts-expect-error Explicit route methods also select their own default.
      r.route("POST", { path: "/bad", ...mapped }, () => ({ count: "1" }));
      // @ts-expect-error An explicit status takes precedence over the method.
      r.route("GET", "/bad", accepted, () => ({ count: "1" }));
      // @ts-expect-error A fixed status validates null rather than producing 204.
      r.post("/bad", accepted, async () => null);
      // @ts-expect-error A standalone handler knows an explicit status.
      const invalid: HttpHandler<typeof accepted> = error;
      const create: HttpHandler<typeof mapped, "/", "POST"> = () => ({ created: "new" });
      r.post("/", mapped, create);
      // @ts-expect-error A POST result cannot be reused for a GET with a different schema.
      r.get("/", mapped, create);
      // @ts-expect-error A declared POST must satisfy the 201 schema, not the 400 schema.
      const wrongPost: HttpHandler<typeof mapped, "/", "POST"> = error;
      const explicit: HttpHandler<typeof accepted, "/", "POST"> = () => ({ job: "42" });
      r.post("/", accepted, explicit);
      void wrongPost;
      const detached: HttpHandler<typeof mapped> = error;
      // @ts-expect-error A broad predeclared result must not widen the selected schema.
      r.get("/bad", mapped, detached);
      r.patch("/:id", accepted, submit);
      r.route("GET", "/:id", accepted, submit);
      class Methods {
        // @ts-expect-error A decorator must not accept a declared error on success.
        @Get("/bad", mapped)
        bad() {
          return error();
        }
        // @ts-expect-error The options-only decorator selects 201.
        @Post({ path: "/bad", ...mapped })
        async wrongDefault() {
          return { count: "1" };
        }
        @Post("/accepted", accepted)
        ok() {
          return { job: "42" };
        }
      }
      void [invalid, Methods];

      const other = () => ({ other: true });
      r.route(method, "/dynamic", mapped, other);
      // @ts-expect-error A dynamic method does not obscure a fixed status.
      r.route(method, "/fixed", accepted, other);
      r.get("/dynamic", { ...mapped, status }, other);
      r.get("/union", { ...mapped, status: status ? 200 : 201 }, other);
      r.get("/unmapped", { ...mapped, status: 203 }, other);
      const dynamicMap: Record<number, (typeof response)[201]> = { 201: response[201] };
      r.get("/dynamic-map", { ...mapped, response: dynamicMap }, other);
      r.get("/nullable", { ...accepted, response: { 202: response[202].nullable() } }, () => null);
      r.get("/empty", mapped, () => null);
      r.post("/empty", mapped, async () => undefined);
      r.get("/raw", accepted, (ctx) => ctx.json(error(), { status: 400 }));
      r.get("/stream", accepted, () => new SseStream());
      r.get("/ignored", { ...mapped, status: 205, response: { 205: response[201] } }, other);
      r.get("/adapter", { ...mapped, response: { 200: PublicUser } }, other);
      r.get("/unknown", { ...mapped, response: { 200: z.coerce.string() } }, other);
      r.get("/default", { response }, other);
      r.get("/strip", { response, responseMode: "strip" }, other);
      r.get("/none", { response, responseMode: "none" }, other);
    };
    void _typeChecks;
  });

  test("compiled routes retain all documented statuses but only prepare the selected validator", async () => {
    const conversions: string[] = [];
    const schema = (name: string): StandardSchemaV1<unknown, unknown> => ({
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => ({}),
          output: () => {
            conversions.push(name);
            return { type: "object", properties: { id: { type: "string" } } };
          },
        },
      },
    });
    const response = { 200: schema("get"), 201: schema("post"), 400: schema("error") };
    const Items = defineController("/items", (r) => {
      r.post("/", { response, responseMode: "validate" }, () => ({ id: "1" }));
    });
    await using app = await HttpFactory.create({
      providers: [Items],
      imports: [HttpModule.forRoot()],
    });
    await app.bootstrap();
    expect(app.server.routes[0]?.response).toEqual(response);
    expect(conversions).toEqual(["post"]);
    const res = await app.inject({ method: "POST", path: "/items" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "1" });
  });

  test("mapped responses keep the same contract with and without middleware", async () => {
    const calls: string[] = [];
    const selected = createSchemaAdapter(async (value, { route }) => {
      calls.push(route.path);
      await Promise.resolve();
      return { value: { count: Number(value) } };
    });
    const unused = createSchemaAdapter(() => {
      throw new Error("unexpected status");
    });
    const mapped = defineRouteSchemas({
      response: { 200: unused, 202: selected, 400: unused },
      responseMode: "validate",
      status: 202,
      responseHeaders: { "x-job": "queued" },
    });
    const pass: HttpMiddlewareFn = async (ctx, next) => {
      ctx.cookies.set("seen", "yes");
      const res = await next();
      res.headers.set("x-layer", "yes");
      return res;
    };
    const Jobs = defineController("/jobs", (r) => {
      r.get("/plain", mapped, () => "42");
      r.get("/chain", { ...mapped, middleware: [pass] }, async () => "42");
      r.get("/missing", { ...mapped, status: 203 }, () => "untouched");
      r.get("/raw", mapped, () => new Response("raw", { status: 201 }));
    });
    await using app = await HttpFactory.create(
      {
        providers: [Jobs],
        imports: [HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 } })],
      },
      { logger: false },
    );
    const server = await app.listen();
    for (const live of [false, true]) {
      const get = (path: string) => (live ? fetch(new URL(path, server.url!)) : app.inject(path));
      for (const path of ["/jobs/plain", "/jobs/chain"]) {
        const res = await get(path);
        expect(res.status).toBe(202);
        expect(res.headers.get("x-job")).toBe("queued");
        expect(await res.json()).toEqual({ count: 42 });
        if (path === "/jobs/chain") {
          expect(res.headers.get("x-layer")).toBe("yes");
          expect(res.headers.get("set-cookie")).toContain("seen=yes");
        }
      }
      const missing = await get("/jobs/missing");
      expect(missing.status).toBe(203);
      expect(await missing.text()).toBe("untouched");
      const raw = await get("/jobs/raw");
      expect(raw.status).toBe(201);
      expect(raw.headers.get("x-job")).toBeNull();
      expect(await raw.text()).toBe("raw");
    }
    expect(calls).toEqual(["/jobs/plain", "/jobs/chain", "/jobs/plain", "/jobs/chain"]);
  });

  test("managed streams bypass mapped JSON validation on fast and middleware routes", async () => {
    const mapped = defineRouteSchemas({ responseMode: "validate", response: { 200: z.string() } });
    const stream = () => new ManagedStream(new Response("stream").body!, { status: 202 });
    const Routes = defineController("/streams", (r) => {
      r.get("/fast", mapped, stream);
      r.get("/chain", { ...mapped, middleware: [async (_ctx, next) => await next()] }, stream);
    });
    await using app = await HttpFactory.create({
      providers: [Routes],
      imports: [HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 } })],
    });
    const server = await app.listen();
    for (const path of ["/streams/fast", "/streams/chain"]) {
      for (const res of [await app.inject(path), await fetch(new URL(path, server.url!))]) {
        expect(res.status).toBe(202);
        expect(await res.text()).toBe("stream");
      }
    }
  });

  test("an unused adapter cannot change strip projection or empty responses", async () => {
    const unused = createSchemaAdapter(() => {
      throw new Error("unexpected error schema");
    });
    const response = { 200: z.object({ id: z.string() }), 400: unused };
    const Items = defineController("/strip", (r) => {
      r.get("/item", { response }, () => ({ id: "1", internal: true }));
      r.get("/empty", { response, status: 200 }, () => null);
      r.get("/absent", { response, status: 200 }, () => undefined);
      r.get("/implicit", { response }, () => undefined);
      r.get("/other", { response, status: 203 }, () => ({ other: true }));
    });
    await using app = await HttpFactory.create({
      providers: [Items],
      imports: [HttpModule.forRoot()],
    });
    for (const [path, status, body] of [
      ["item", 200, '{"id":"1"}'],
      ["empty", 200, ""],
      ["absent", 200, ""],
      ["implicit", 204, ""],
      ["other", 203, '{"other":true}'],
    ] as const) {
      const res = await app.inject(`/strip/${path}`);
      expect(res.status).toBe(status);
      expect(await res.text()).toBe(body);
    }
  });

  test("205 preserves headers and skips response validation with and without middleware", async () => {
    let validations = 0;
    const schema = createSchemaAdapter((value) => {
      validations++;
      return { value };
    });
    const reset = {
      status: 205,
      responseHeaders: { "x-reset": "yes" },
      response: { 200: schema, 205: schema },
    } as const;

    @Controller("/reset")
    class ResetController {
      static readonly inject = [];

      @Get("/plain", reset)
      plain() {
        return "ignored";
      }

      @Middleware(async (_ctx, next) => next())
      @Get("/chain", reset)
      async chain() {
        return { ignored: true };
      }
    }

    const app = await HttpFactory.create({
      imports: [HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 } })],
      providers: [ResetController],
    });
    apps.push(app);
    const server = await app.listen();
    for (const path of ["/reset/plain", "/reset/chain"]) {
      const url = new URL(path, server.url);
      for (const res of [
        await app.inject(path),
        await server.fetch(new Request(url.href)),
        await fetch(url),
      ]) {
        expect(res.status).toBe(205);
        expect(res.headers.get("x-reset")).toBe("yes");
        expect(await res.text()).toBe("");
      }
    }
    expect(validations).toBe(0);
  });

  test("rejects invalid responseMode in RouteSchemas and HttpModule.forRoot", async () => {
    expect(() => {
      @Controller("/bad")
      class BadRouteMode {
        @Get("/", { responseMode: "invalid" as never })
        read() {
          return {};
        }
      }
      return BadRouteMode;
    }).toThrow(HttpDefinitionError);

    await expect(
      HttpFactory.create({
        imports: [HttpModule.forRoot({ responseMode: "invalid" as never })],
      }),
    ).rejects.toThrow(/responseMode must be/);
  });

  test("AOT --no-compile-function-source compatibility: isEsClass middleware detection and ELIDE_CONTEXT_METADATA", async () => {
    const { canElideContext, ELIDE_CONTEXT_METADATA } = await import("../src/routing/index.ts");

    function strippedZeroArg() {
      return { ok: true };
    }
    const origToString = Function.prototype.toString;
    Function.prototype.toString = function (this: Function) {
      if (this === strippedZeroArg) return "function strippedZeroArg() {\n    [native code]\n}";
      return origToString.call(this);
    };
    try {
      // Without ELIDE_CONTEXT_METADATA, [native code] falls back safely to false (Tier 2 passes ctx)
      expect(canElideContext(strippedZeroArg)).toBe(false);
      // With ELIDE_CONTEXT_METADATA, elision remains enabled even without function source
      Object.defineProperty(strippedZeroArg, ELIDE_CONTEXT_METADATA, { value: true });
      expect(canElideContext(strippedZeroArg)).toBe(true);
    } finally {
      Function.prototype.toString = origToString;
    }
  });

  test("JIT whitelist serializer handles 3+, nested, array, optional, non-identifier keys, and toJSON parity", async () => {
    const Dto = typebox(
      Type.Object({
        id: Type.String(),
        count: Type.Number(),
        active: Type.Boolean(),
        note: Type.Optional(Type.String()),
        "a-b": Type.Optional(Type.String()),
        'x"y': Type.Optional(Type.Number()),
        nested: Type.Optional(
          Type.Object({
            tag: Type.String(),
            flag: Type.Boolean(),
            rank: Type.Number(),
          }),
        ),
        items: Type.Optional(
          Type.Array(
            Type.Object({
              k: Type.String(),
              v: Type.Number(),
              ok: Type.Boolean(),
            }),
          ),
        ),
      }),
    );

    const { compileResponseProcessor } = await import("../src/validation/response-serializer.ts");
    const enc = compileResponseProcessor(Dto, "strip", 200, 200, false)!.syncSerializer!;

    const full = {
      id: 'u"1\n\\',
      count: Number.POSITIVE_INFINITY,
      active: false,
      note: "hello",
      "a-b": "dash",
      'x"y': 7,
      nested: { tag: "t", flag: true, rank: 2, secret: "drop" },
      items: [
        { k: "a", v: 1, ok: true, leak: "drop" },
        { k: "b", v: Number.NaN, ok: false, leak: "drop" },
      ],
      topSecret: "drop",
    };
    const expectedFull = {
      id: 'u"1\n\\',
      count: null,
      active: false,
      note: "hello",
      "a-b": "dash",
      'x"y': 7,
      nested: { tag: "t", flag: true, rank: 2 },
      items: [
        { k: "a", v: 1, ok: true },
        { k: "b", v: null, ok: false },
      ],
    };
    expect(enc(full, 200)).toBe(JSON.stringify(expectedFull));

    // All optional fields omitted / undefined
    expect(enc({ secret: 1 }, 200)).toBe("{}");
    expect(enc({ id: undefined, count: undefined, active: undefined }, 200)).toBe("{}");

    // toJSON() override
    expect(
      enc(
        {
          id: "wrong",
          toJSON: () => ({ id: "right", count: 3, active: true, extra: "drop" }),
        },
        200,
      ),
    ).toBe(JSON.stringify({ id: "right", count: 3, active: true }));

    // Non-object / array fallback
    expect(enc("raw", 200)).toBe('"raw"');
    expect(enc(null, 200)).toBe("null");
  });
});
