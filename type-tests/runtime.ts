import assert from "node:assert/strict";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpFactory,
  HttpModule,
  HttpDefinitionError,
  createMetadataKey,
  createSchemaAdapter,
  createStateKey,
  defineContextProperty,
  defineController,
  type HttpMiddleware,
  type HttpMiddlewareFn,
  type InjectRequestOptions,
  type RouteSchemas,
  type RouteContext,
  type HttpMethod,
} from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";
import { Type } from "@sinclair/typebox";
import { z } from "zod";
import type { Check, Equal } from "./exports.js";

const user = createStateKey<{ id: string; role: "admin" | "member" }>("profile");
const num = createStateKey<number>("n");
const mode = createMetadataKey<string>("mode");
const result = z.object({ id: z.number() });
const paths: string[] = [];
const methods: HttpMethod[] = [];
const raw: string[] = [];
const first: HttpMiddlewareFn = async (ctx, next) => {
  if (ctx.path === "/missing") methods.push(ctx.method, ctx.route.method);
  if (ctx.route.path === "/users/:id") {
    paths.push("global");
    raw.push(typeof ctx.params.id, typeof ctx.query.get("page"), typeof ctx.headers.get("x-trace"));
  }
  const promise = next();
  assert.ok(promise instanceof Promise);
  const response = await promise;
  if (ctx.route.path === "/users/:id") paths.push("after");
  return response;
};
const controller: HttpMiddlewareFn = (ctx, next) => {
  if (ctx.route.path === "/users/:id") paths.push("controller");
  ctx.set(num, 7);
  return next();
};
const route: HttpMiddlewareFn = (ctx, next) => {
  paths.push(`route:${ctx.get(num)}`);
  ctx.set(user, { id: "u1", role: "admin" });
  return next();
};
defineContextProperty("profile", user);
const seenSync: boolean[] = [];
const sync: HttpMiddleware<true> = {
  sync: true,
  handle(_, next) {
    const out = next();
    seenSync.push(out instanceof Promise);
    return out;
  },
};
const wide: RouteSchemas = { query: z.object({ id: z.coerce.number() }) };
const dynamic = (enable: boolean) => ({ query: enable ? result : undefined });
const undefinedQuery = createSchemaAdapter<undefined>(() => ({ value: undefined }));
@Controller("/decorated")
class Decorated {
  static inject = [];
  @Get("/:id")
  one(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id };
  }
}
const routes = defineController({ middleware: [controller] }, (r) => {
  r.get(
    "/users/:id",
    {
      params: z.object({ id: z.coerce.number() }),
      query: z.object({
        page: z.string().transform(Number),
        active: z.stringbool().default(false),
        tags: z.array(z.string()),
        q: z.string().optional(),
      }),
      headers: z.object({ "x-trace": z.string().transform((s) => s.length) }),
      middleware: [route],
    },
    (ctx) => {
      paths.push("handler");
      return {
        id: ctx.params.id,
        raw: ctx.rawParams.id,
        query: ctx.query,
        trace: ctx.headers["x-trace"],
        same: ctx.valid.query === ctx.query,
        profile: ctx.profile,
        user: ctx.get(user),
        num: ctx.get(num),
      };
    },
  );
  r.get("/absent", (ctx) => ({ has: ctx.has(user), profile: ctx.profile, user: ctx.get(user) }));
  r.get("/files/*", (ctx) => ({ path: ctx.params["*"] }));
  r.get("/u/:id/detail", (ctx) => ({ params: ctx.params }));
  r.post(
    "/json",
    {
      body: z.object({
        profile: z.object({
          level: z.string().transform(Number),
          label: z.string().default("new"),
        }),
        mode: z.union([z.literal("off"), z.object({ until: z.number() })]),
      }),
    },
    async (ctx) => ({ ...ctx.body, valid: ctx.valid.body === ctx.body }),
  );
  r.post("/form", { body: z.object({ size: z.coerce.number() }) }, (ctx) => ctx.body);
  r.post(
    "/upload",
    { body: z.object({ title: z.string(), file: z.file() }), limits: { maxFiles: 1 } },
    (ctx) => ({ title: ctx.body.title, name: ctx.body.file.name, size: ctx.body.file.size }),
  );
  r.post(
    "/adapter",
    { body: createSchemaAdapter(async (v) => ({ value: String(v).length })) },
    (ctx) => ({ length: ctx.body }),
  );
  r.get(
    "/width",
    {
      query: typebox(
        Type.Object({ width: Type.Transform(Type.String()).Decode(Number).Encode(String) }),
      ),
    },
    (ctx) => ctx.query,
  );
  r.get("/strip", { response: result }, () => ({ id: 1, extra: 2 }));
  r.get("/none", { response: result, responseMode: "none" }, () => ({ id: 1, extra: 2 }));
  const positive = z.object({ id: z.number().positive() });
  r.get("/validate", { response: positive, responseMode: "validate" }, () => ({ id: -1 }));
  r.post(
    "/status",
    {
      status: 201,
      responseMode: "validate",
      response: { 200: result, 201: positive },
    },
    async () => ({ id: -1 }),
  );
  r.get("/metadata", { metadata: [[mode, "ok"]] }, (ctx) => {
    const value = ctx.route.metadata.get(mode);
    type _Static = Check<Equal<typeof value, string | undefined>>;
    return { value, kind: typeof value };
  });
  r.get("/state", (ctx) => {
    // @ts-expect-error TS2769 B02 Raw state writes reject wrong value for typed StateKey.
    ctx.state.set(num, "wrong");
    const value = ctx.get(num);
    type _Static = Check<Equal<typeof value, number | undefined>>;
    return { value, kind: typeof value };
  });
  r.get("/sync", { middleware: [sync] }, () => ({ ok: true }));
  r.get("/wide", wide, (ctx) => ({ actual: ctx.query }));
  r.get("/maybe", dynamic(false), (ctx) => ({ raw: ctx.query instanceof URLSearchParams }));
  r.get("/undefined", { query: undefinedQuery }, (ctx) => {
    type _Expected = Check<Equal<typeof ctx.query, undefined>>;
    return {
      actual: typeof ctx.query,
      valid: typeof ctx.valid.query,
      raw: Object.is(ctx.query, ctx.searchParams),
    };
  });
  r.post(
    "/undefined-all/:id",
    {
      params: undefinedQuery,
      query: z.object({}).transform(() => undefined),
      headers: undefinedQuery,
      body: undefinedQuery,
    },
    (ctx) => {
      type _Expected = Check<
        Equal<
          [typeof ctx.params, typeof ctx.query, typeof ctx.headers, typeof ctx.body],
          [undefined, undefined, undefined, undefined]
        >
      >;
      return {
        params: Object.is(ctx.params, ctx.rawParams),
        query: Object.is(ctx.query, ctx.searchParams),
        headers: Object.is(ctx.headers, ctx.requestHeaders),
        body: typeof ctx.body,
        valid: [
          typeof ctx.valid.params,
          typeof ctx.valid.query,
          typeof ctx.valid.headers,
          typeof ctx.valid.body,
        ],
      };
    },
  );
  r.get("/raw", (ctx) => ({ params: typeof ctx.req.params, cookies: typeof ctx.req.cookies }));
  r.get("/raw-read", (ctx) => ctx.req.cookies.get("theme"));
  r.get(
    "/convert",
    { response: z.object({ id: z.string().transform(Number) }), responseMode: "validate" },
    async () => ({ id: "7" }),
  );
  r.post(
    "/status-ok",
    {
      status: 201,
      responseMode: "validate",
      response: { 200: z.object({ ok: z.boolean() }), 201: result },
    },
    async () => ({ id: 1 }),
  );
  r.get("/explicit", { response: result, responseMode: "validate" }, (ctx) =>
    ctx.json({ explicit: true }, { status: 202 }),
  );
  r.get("/sync-ok", { middleware: [{ sync: true, handle: (_, next) => next() }] }, () => ({
    ok: true,
  }));
});
const nested = defineController("/teams/:team", (r) => {
  r.get("/members/:id", (ctx) => ({ params: ctx.params }));
});
assert.throws(() => defineContextProperty("query", num), HttpDefinitionError);
assert.throws(
  () =>
    defineController((r) => {
      const config: RouteSchemas = { path: "/b" };
      r.get("/a", config, () => "ok");
    }),
  /conflicts/,
);
assert.throws(
  () =>
    // @ts-expect-error TS2345 B09 Setup must be synchronous.
    defineController(async (r) => {
      r.get(() => "ok");
    }),
  /synchronous/,
);
assert.throws(
  () =>
    defineController((r) => {
      r.get("/", { response: { 700: result } }, () => "ok");
    }),
  /700/,
);
const root = defineModule({
  providers: [routes, nested, Decorated],
  imports: [HttpModule.forRoot()],
});
const app = await HttpFactory.create(root, { logger: false });
app.use(first);
let requests = 0;
async function expect(input: string | InjectRequestOptions, status: number, json?: unknown) {
  const response = await app.inject(input);
  ++requests;
  const text = await response.text();
  const url = typeof input === "string" ? input : input.path;
  console.log(url, response.status, text.slice(0, 240));
  assert.equal(response.status, status, url);
  if (json !== undefined) assert.deepEqual(JSON.parse(text), json, url);
}
try {
  const profile = { id: "u1", role: "admin" };
  await expect(
    { path: "/users/9?page=2&tags=a&tags=b&active=false", headers: { "X-Trace": "abc" } },
    200,
    {
      id: 9,
      raw: "9",
      query: { page: 2, tags: ["a", "b"], active: false },
      trace: 3,
      same: true,
      profile,
      user: profile,
      num: 7,
    },
  );
  assert.deepEqual(paths, ["global", "controller", "route:7", "handler", "after"]);
  assert.deepEqual(raw, ["string", "string", "string"]);
  await expect({ path: "/users/8?page=1&tags=a&tags=b", headers: { "x-trace": "h" } }, 200, {
    id: 8,
    raw: "8",
    query: { page: 1, tags: ["a", "b"], active: false },
    trace: 1,
    same: true,
    profile,
    user: profile,
    num: 7,
  });
  await expect({ path: "/users/1?tags=x&tags=y", headers: { "x-trace": "ok" } }, 400);
  await expect("/absent", 200, { has: false });
  await expect("/files/a/b", 200, { path: "a/b" });
  await expect("/u/2/detail", 200, { params: { id: "2" } });
  await expect("/teams/t/members/4", 200, { params: { team: "t", id: "4" } });
  await expect("/decorated/42", 200, { id: "42" });
  const post = (path: string, body: unknown) => ({ method: "POST", path, body });
  await expect(post("/json", { profile: { level: "6" }, mode: { until: 9 } }), 201, {
    profile: { level: 6, label: "new" },
    mode: { until: 9 },
    valid: true,
  });
  await expect(post("/json", { profile: { level: 6 }, mode: "off" }), 400);
  await expect({ ...post("/json", "plain"), headers: { "content-type": "text/plain" } }, 400);
  await expect(
    {
      ...post("/form", "size=8"),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    },
    201,
    { size: 8 },
  );
  const upload = new FormData();
  upload.set("title", "a");
  upload.set("file", new File(["abc"], "a.txt", { type: "text/plain" }));
  await expect(post("/upload", upload), 201, { title: "a", name: "a.txt", size: 3 });
  await expect(post("/adapter", "test"), 201, { length: 4 });
  await expect("/width?width=27", 200, { width: 27 });
  await expect("/strip", 200, { id: 1 });
  await expect("/none", 200, { id: 1, extra: 2 });
  await expect("/validate", 500);
  await expect({ method: "POST", path: "/status" }, 500);
  await expect({ method: "POST", path: "/status-ok" }, 201, { id: 1 });
  await expect("/explicit", 202, { explicit: true });
  await expect("/sync-ok", 200, { ok: true });
  await expect("/metadata", 200, { value: "ok", kind: "string" });
  await expect("/state", 200, { value: "wrong", kind: "string" });
  await expect("/sync", 200, { ok: true });
  assert.deepEqual(seenSync, [false]);
  await expect("/wide?id=4", 200, { actual: { id: 4 } });
  await expect("/maybe", 200, { raw: true });
  await expect("/undefined", 200, { actual: "undefined", valid: "undefined", raw: false });
  await expect(post("/undefined-all/3", "test"), 201, {
    params: false,
    query: false,
    headers: false,
    body: "undefined",
    valid: ["undefined", "undefined", "undefined", "undefined"],
  });
  await expect("/convert", 200, { id: 7 });
  await expect("/raw", 200, { params: "undefined", cookies: "undefined" });
  await expect("/raw-read", 500);
  await expect({ method: "PROPFIND", path: "/missing" }, 404);
  assert.deepEqual(methods, ["PROPFIND", "PROPFIND"]);
  console.log(`Verified ${requests} requests and 4 registration errors`);
} finally {
  await app.close();
}
