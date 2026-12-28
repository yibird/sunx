import { afterEach, expect, test } from "bun:test";
import type { BunRequest } from "bun";
import { defineModule } from "@sunxjs/core";
import { Type } from "@sinclair/typebox";
import { type as ark } from "arktype";
import * as v from "valibot";
import { z } from "zod";
import { typebox } from "../src/validation/typebox.ts";
import {
  Controller,
  createSchemaAdapter,
  Get,
  HttpDefinitionError,
  HttpValidationError,
  Post,
  type HttpMiddleware,
  type RouteContext,
  type StandardSchemaV1,
} from "../index.ts";
import { closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

async function started(controller: object) {
  const feature = { name: "Validation", providers: [controller as never] };
  return startHttp({
    feature,
    controllers: [{ controller: controller as never, module: feature }],
  });
}

test("Zod Standard Schemas validate and transform params, query and headers", async () => {
  const params = z.object({ id: z.coerce.number().int().positive() });
  const query = z.object({
    tags: z.union([z.string(), z.array(z.string())]).optional(),
    page: z.coerce.number().default(1),
  });
  const headers = z.object({ "x-token": z.string().min(3) });

  @Controller("/zod")
  class ZodController {
    @Get("/users/:id", { params })
    find(ctx: RouteContext<{ params: typeof params }, "/users/:id">) {
      return { raw: ctx.req.params?.id, id: ctx.params.id };
    }

    @Get("/search", { query })
    search(ctx: RouteContext<{ query: typeof query }, "/search">) {
      return ctx.query;
    }

    @Get("/secure", { headers })
    secure(ctx: RouteContext<{ headers: typeof headers }, "/secure">) {
      return ctx.headers;
    }

    @Get("/multi/:id", {
      params: z.object({ id: z.coerce.number().positive() }),
      query: z.object({ q: z.string() }),
    })
    multi() {
      return "unreachable";
    }
  }
  localMetadata(ZodController);
  const { server } = await started(ZodController);
  const base = server.url!.replace(/\/$/, "");

  const found = await fetch(`${base}/zod/users/42`);
  expect(await found.json()).toEqual({ raw: "42", id: 42 });

  const invalid = await fetch(`${base}/zod/users/nope`);
  expect(invalid.status).toBe(400);
  const invalidBody = (await invalid.json()) as {
    statusCode: number;
    message: string;
    details: { issues: { source: string; message: string; path?: unknown[] }[] };
  };
  expect(invalidBody.statusCode).toBe(400);
  expect(invalidBody.message).toBe("Request validation failed");
  expect(invalidBody.details.issues[0]).toMatchObject({ source: "params" });

  const searched = await (await fetch(`${base}/zod/search?tags=a&tags=b&page=2`)).json();
  expect(searched).toEqual({ tags: ["a", "b"], page: 2 });
  expect(await (await fetch(`${base}/zod/search?tags=solo`)).json()).toEqual({
    tags: "solo",
    page: 1,
  });

  expect(
    await (await fetch(`${base}/zod/secure`, { headers: { "x-token": "secret" } })).json(),
  ).toEqual({ "x-token": "secret" });
  expect((await fetch(`${base}/zod/secure`, { headers: { "x-token": "x" } })).status).toBe(400);

  const multi = await fetch(`${base}/zod/multi/nope`);
  expect(multi.status).toBe(400);
  const multiBody = (await multi.json()) as { details: { issues: { source: string }[] } };
  expect(new Set(multiBody.details.issues.map((issue) => issue.source))).toEqual(
    new Set(["params", "query"]),
  );

  const secureRoute = server.routes.find((candidate) => candidate.path === "/zod/secure")!;
  expect(secureRoute.jsonSchema?.headers).toMatchObject({
    type: "object",
    required: ["x-token"],
    properties: { "x-token": { type: "string", minLength: 3 } },
  });
});

test("middleware sees raw params while the handler gets validated input and POST defaults to 201", async () => {
  const params = z.object({ id: z.coerce.number().int().positive() });
  const seen: unknown[] = [];

  class RawParamsMiddleware implements HttpMiddleware {
    async handle(ctx: Parameters<HttpMiddleware["handle"]>[0], next: () => Promise<Response>) {
      seen.push((ctx.req as BunRequest & { params?: Record<string, string> }).params?.id);
      return next();
    }
  }

  @Controller("/flow")
  class FlowController {
    @Post("/:id", { params })
    create(ctx: RouteContext<{ params: typeof params }, "/:id">) {
      return { id: ctx.params.id };
    }
  }
  localMetadata(RawParamsMiddleware);
  localMetadata(FlowController);
  const feature = defineModule({ name: "Flow", providers: [RawParamsMiddleware, FlowController] });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: FlowController, module: feature }],
    middleware: [{ middleware: RawParamsMiddleware, module: feature }],
  });

  const response = await fetch(`${server.url!.replace(/\/$/, "")}/flow/7`, { method: "POST" });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ id: 7 });
  expect(seen).toEqual(["7"]);
});

test("validated RouteContext keeps the full request context and response helpers", async () => {
  const params = z.object({ id: z.coerce.number().int().positive() });
  const SEEN = Symbol("seen");

  @Controller("/validated-context")
  class ValidatedContextController {
    @Get("/:id", { params })
    inspect(ctx: RouteContext<{ params: typeof params }, "/:id">) {
      ctx.state.set(SEEN, true);
      ctx.cookies.set("theme", "dark");
      ctx.abort(new Error("stop"));
      const text = ctx.text("t");
      const html = ctx.html("<p>x</p>");
      const moved = ctx.redirect("/elsewhere");
      const empty = ctx.noContent();
      return ctx.json(
        {
          id: ctx.params.id,
          state: ctx.state.get(SEEN),
          scope: ctx.scope !== undefined,
          aborted: ctx.signal.aborted,
          text: text.headers.get("content-type"),
          html: html.status,
          redirect: moved.status,
          empty: empty.status,
        },
        { status: 202 },
      );
    }
  }
  localMetadata(ValidatedContextController);
  const feature = defineModule({
    name: "ValidatedContext",
    providers: [ValidatedContextController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: ValidatedContextController, module: feature }],
  });

  const response = await fetch(`${server.url!.replace(/\/$/, "")}/validated-context/5`);
  expect(response.status).toBe(202);
  expect(response.headers.get("set-cookie")).toContain("theme=dark");
  expect(await response.json()).toMatchObject({
    id: 5,
    state: true,
    scope: true,
    aborted: true,
    html: 200,
    redirect: 302,
    empty: 204,
  });
});

test("Zod body schemas support JSON, form, text, empty and raw request access", async () => {
  const jsonBody = z.object({ name: z.string().min(2), age: z.coerce.number().int().positive() });

  @Controller("/body")
  class BodyController {
    @Post("/json", { body: jsonBody, preserveRawBody: true })
    async json(ctx: RouteContext<{ body: typeof jsonBody }, "/json">) {
      const raw = await ctx.req.json();
      return { input: ctx.body, raw };
    }

    @Post("/form", { body: jsonBody })
    form(ctx: RouteContext<{ body: typeof jsonBody }, "/form">) {
      return ctx.body;
    }

    @Post("/text", { body: z.string().min(2) })
    text(ctx: RouteContext<{ body: ReturnType<typeof z.string> }, "/text">) {
      return { body: ctx.body };
    }

    @Post("/empty", { body: z.any() })
    empty(ctx: RouteContext<{ body: ReturnType<typeof z.any> }, "/empty">) {
      return { empty: ctx.body === undefined };
    }
  }
  localMetadata(BodyController);
  const { server } = await started(BodyController);
  const base = server.url!.replace(/\/$/, "");

  const valid = await fetch(`${base}/body/json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Ada", age: "30" }),
  });
  expect(await valid.json()).toEqual({
    input: { name: "Ada", age: 30 },
    raw: { name: "Ada", age: "30" },
  });

  const invalid = await fetch(`${base}/body/json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "A" }),
  });
  expect(invalid.status).toBe(400);
  expect(
    ((await invalid.json()) as { details: { issues: { source: string }[] } }).details.issues[0]!
      .source,
  ).toBe("body");

  const malformed = await fetch(`${base}/body/json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  expect(malformed.status).toBe(400);
  expect(
    ((await malformed.json()) as { details: { issues: { message: string }[] } }).details.issues[0]!
      .message,
  ).toContain("Invalid request body");

  const form = await fetch(`${base}/body/form`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "name=Ada&age=30",
  });
  expect(await form.json()).toEqual({ name: "Ada", age: 30 });

  const text = await fetch(`${base}/body/text`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "hello",
  });
  expect(await text.json()).toEqual({ body: "hello" });

  const empty = await fetch(`${base}/body/empty`, { method: "POST" });
  expect(await empty.json()).toEqual({ empty: true });
});

test("Valibot and ArkType work through Standard Schema without adapters", async () => {
  const valibotBody = v.object({ name: v.pipe(v.string(), v.minLength(2)) });
  const arkBody = ark({ name: "string", count: "number" });

  @Controller("/standard")
  class StandardController {
    @Post("/valibot", { body: valibotBody })
    valibot(ctx: RouteContext<{ body: typeof valibotBody }, "/valibot">) {
      return ctx.body;
    }

    @Post("/ark", { body: arkBody })
    ark(ctx: RouteContext<{ body: typeof arkBody }, "/ark">) {
      return ctx.body;
    }
  }
  localMetadata(StandardController);
  const { server } = await started(StandardController);
  const base = server.url!.replace(/\/$/, "");
  const post = (path: string, body: unknown) =>
    fetch(`${base}/standard/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  expect(await (await post("valibot", { name: "Ada" })).json()).toEqual({ name: "Ada" });
  expect((await post("valibot", { name: "A" })).status).toBe(400);
  expect(await (await post("ark", { name: "Ada", count: 2 })).json()).toEqual({
    name: "Ada",
    count: 2,
  });
  expect((await post("ark", { name: "Ada", count: "two" })).status).toBe(400);
});

test("TypeBox adapter converts values and exposes native JSON Schema on the route", async () => {
  const params = typebox(Type.Object({ id: Type.Integer({ minimum: 1 }) }));
  const body = typebox(Type.Object({ name: Type.String({ minLength: 2 }) }));

  @Controller("/typebox")
  class TypeBoxController {
    @Get("/users/:id", { params })
    find(ctx: RouteContext<{ params: typeof params }, "/users/:id">) {
      return { id: ctx.params.id };
    }

    @Post("/users", { body })
    create(ctx: RouteContext<{ body: typeof body }, "/users">) {
      return ctx.body;
    }
  }
  localMetadata(TypeBoxController);
  const { server } = await started(TypeBoxController);
  const base = server.url!.replace(/\/$/, "");

  expect(await (await fetch(`${base}/typebox/users/42`)).json()).toEqual({ id: 42 });
  expect((await fetch(`${base}/typebox/users/nope`)).status).toBe(400);
  expect(
    await (
      await fetch(`${base}/typebox/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada" }),
      })
    ).json(),
  ).toEqual({ name: "Ada" });
  expect(
    (
      await fetch(`${base}/typebox/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "A" }),
      })
    ).status,
  ).toBe(400);

  const route = server.routes.find((candidate) => candidate.path === "/typebox/users/:id")!;
  const jsonSchema = route.jsonSchema!.params as {
    type: string;
    properties: { id: { type: string; minimum: number } };
  };
  expect(jsonSchema.type).toBe("object");
  expect(jsonSchema.properties.id).toMatchObject({ type: "integer", minimum: 1 });
});

test("custom adapters can validate, transform and publish JSON Schema", async () => {
  const identity = createSchemaAdapter<Record<string, unknown>>((value) => ({
    value: value as Record<string, unknown>,
  }));
  const uppercase = createSchemaAdapter<{ q: string }>(
    (value, context) => {
      const input = value as { q?: unknown };
      return typeof input?.q === "string" && input.q.length > 0
        ? { value: { q: `${context.source}:${input.q.toUpperCase()}` } }
        : { issues: [{ message: "q is required", path: ["q"] }] };
    },
    {
      jsonSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    },
  );

  const emptyIssues = createSchemaAdapter(() => ({ issues: [] }));
  const invalidResult = createSchemaAdapter(() => ({}) as never);

  @Controller("/adapter")
  class AdapterController {
    @Get("/upper", { query: uppercase })
    upper(ctx: RouteContext<{ query: typeof uppercase }, "/upper">) {
      return ctx.query;
    }

    @Get("/empty", { query: emptyIssues })
    empty() {
      return "unreachable";
    }

    @Get("/invalid", { query: invalidResult })
    invalid() {
      return "unreachable";
    }

    @Get("/proto", { query: identity })
    proto(ctx: RouteContext<{ query: typeof identity }, "/proto">) {
      return {
        keys: Object.keys(ctx.query),
        proto: ctx.query.__proto__,
        polluted: ({} as Record<string, unknown>).polluted ?? null,
      };
    }
  }
  localMetadata(AdapterController);
  const { server } = await started(AdapterController);
  const base = server.url!.replace(/\/$/, "");

  expect(await (await fetch(`${base}/adapter/upper?q=hi`)).json()).toEqual({ q: "query:HI" });
  expect((await fetch(`${base}/adapter/upper`)).status).toBe(400);
  const empty = await fetch(`${base}/adapter/empty?q=hi`);
  expect(empty.status).toBe(400);
  expect(
    ((await empty.json()) as { details: { issues: { message: string }[] } }).details.issues[0]!
      .message,
  ).toBe("Validation failed");
  expect((await fetch(`${base}/adapter/invalid?q=hi`)).status).toBe(500);

  const route = server.routes.find((candidate) => candidate.path === "/adapter/upper")!;
  expect(route.jsonSchema?.query).toMatchObject({ type: "object", required: ["q"] });

  const proto = await fetch(`${base}/adapter/proto?__proto__=polluted&constructor=x`);
  expect(proto.status).toBe(200);
  expect(await proto.json()).toEqual({
    keys: ["__proto__", "constructor"],
    proto: "polluted",
    polluted: null,
  });
});

test("async Standard Schema validation and binary bodies are supported", async () => {
  const asyncSchema: StandardSchemaV1<unknown, string> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: async (value) => ({
        value: typeof value === "string" ? value.toUpperCase() : "not-a-string",
      }),
    },
  };
  const binary = createSchemaAdapter<Uint8Array>((value) =>
    value instanceof Uint8Array ? { value } : { issues: [{ message: "expected bytes" }] },
  );
  const noJsonSchema: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) => ({ value }),
      jsonSchema: {
        input: () => {
          throw new Error("JSON Schema unavailable");
        },
      },
    },
  };

  @Controller("/async")
  class AsyncController {
    @Get("/no-json", { query: noJsonSchema })
    noJson(ctx: RouteContext<{ query: typeof noJsonSchema }, "/no-json">) {
      return ctx.json(ctx.query);
    }

    @Post("/standard", { body: asyncSchema })
    standard(ctx: RouteContext<{ body: typeof asyncSchema }, "/standard">) {
      return { body: ctx.body };
    }

    @Post("/binary", { body: binary })
    binary(ctx: RouteContext<{ body: typeof binary }, "/binary">) {
      return { size: ctx.body.byteLength };
    }
  }
  localMetadata(AsyncController);
  const { server } = await started(AsyncController);
  const base = server.url!.replace(/\/$/, "");

  const standard = await fetch(`${base}/async/standard`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "hello",
  });
  expect(await standard.json()).toEqual({ body: "HELLO" });

  const bytes = await fetch(`${base}/async/binary`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array([1, 2, 3]),
  });
  expect(await bytes.json()).toEqual({ size: 3 });

  const noJson = server.routes.find((candidate) => candidate.path === "/async/no-json")!;
  expect(noJson.jsonSchema).toBeUndefined();
});

test("TypeBox fast-check path, coercion/default fallback, transform decode, and concurrent body-only POSTs", async () => {
  const { Type } = await import("@sinclair/typebox");
  const { typebox } = await import("../src/validation/typebox.ts");
  const { FAST_SCHEMA_CHECK } = await import("../src/validation/schema.ts");

  const PlainBody = typebox(
    Type.Object({
      id: Type.String(),
      count: Type.Number(),
      role: Type.String({ default: "member" }),
    }),
  );
  const TransformedBody = typebox(
    Type.Object({
      code: Type.Transform(Type.String())
        .Decode((s) => s.toUpperCase())
        .Encode((s) => s.toLowerCase()),
    }),
  );

  expect(typeof (PlainBody as unknown as Record<symbol, unknown>)[FAST_SCHEMA_CHECK]).toBe(
    "function",
  );
  expect(
    (TransformedBody as unknown as Record<symbol, unknown>)[FAST_SCHEMA_CHECK],
  ).toBeUndefined();

  @Controller("/tb-fast")
  class TbFastController {
    @Post("/plain", { body: PlainBody })
    async plain(ctx: RouteContext<{ body: typeof PlainBody }, "/plain">) {
      await Bun.sleep(1);
      return ctx.body;
    }

    @Post("/transform", { body: TransformedBody })
    transform(ctx: RouteContext<{ body: typeof TransformedBody }, "/transform">) {
      return ctx.body;
    }
  }
  localMetadata(TbFastController);
  const { server } = await started(TbFastController);
  const base = server.url!.replace(/\/$/, "");

  // Fast-check exact match + concurrent slot isolation
  const concurrent = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      fetch(`${base}/tb-fast/plain`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: `u-${i}`, count: i, role: "admin" }),
      }).then((r) => r.json() as Promise<{ id: string; count: number; role: string }>),
    ),
  );
  for (let i = 0; i < concurrent.length; i++) {
    expect(concurrent[i]).toEqual({ id: `u-${i}`, count: i, role: "admin" });
  }

  // Fallback to Value.Default / Value.Convert when fast-check returns false
  const coerced = await fetch(`${base}/tb-fast/plain`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "u-coerced", count: "42", extra: "stripped" }),
  });
  expect(coerced.status).toBe(201);
  expect(await coerced.json()).toEqual({ id: "u-coerced", count: 42, role: "member" });

  // Invalid JSON body decode error
  const badJson = await fetch(`${base}/tb-fast/plain`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{invalid",
  });
  expect(badJson.status).toBe(400);

  // Transform schema bypasses fast-check and runs Decode
  const transformed = await fetch(`${base}/tb-fast/transform`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "abc" }),
  });
  expect(transformed.status).toBe(201);
  expect(await transformed.json()).toEqual({ code: "ABC" });
});

test("invalid route schemas are rejected at decoration time", () => {
  expect(() => {
    @Controller("/invalid-schema")
    class InvalidSchemaController {
      @Get("/", { query: {} as never })
      index() {
        return "unreachable";
      }
    }
    return InvalidSchemaController;
  }).toThrow(HttpDefinitionError);

  expect(() => {
    @Controller("/legacy")
    class LegacyController {
      @Get("/", { schema: { query: {} as never } } as never)
      index() {
        return "unreachable";
      }
    }
    return LegacyController;
  }).toThrow(/not \{ schema: \{ \.\.\. \} \}/);
});

test("HttpValidationError exposes structured issues", () => {
  const error = new HttpValidationError([{ source: "body", message: "bad", path: ["name"] }]);
  expect(error.status).toBe(400);
  expect(error.message).toBe("Request validation failed");
  expect(error.issues).toHaveLength(1);
  expect(error.details).toEqual({ issues: [{ source: "body", message: "bad", path: ["name"] }] });
});
