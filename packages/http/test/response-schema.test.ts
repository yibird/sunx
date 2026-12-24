import { afterEach, describe, expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import { createLogger, type Logger } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Middleware,
  Post,
  type HttpApp,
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
});
