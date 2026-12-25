import { createToken } from "@sunxjs/core";
import {
  Controller,
  Get,
  Post,
  HttpModule,
  defineController,
  defineRouteSchemas,
  createSchemaAdapter,
  registerJsonSchemaConverter,
  type RouteContext,
  type RouteParams,
  type HttpHandler,
  type ControllerRouteBuilder,
  type InferSchemaOutput,
  type RouteSchemas,
  type HttpMethod,
  type RouteResult,
} from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";
import { Type } from "@sinclair/typebox";
import { z } from "zod";
import type { Check, Equal, IsAny } from "./exports.js";

const query = z.object({
  page: z.string().transform(Number),
  active: z.stringbool().default(false),
  q: z.string().optional(),
  tags: z.array(z.string()),
});
const body = z.object({
  name: z.string(),
  profile: z.object({ level: z.string().transform(Number), label: z.string().default("new") }),
  mode: z.union([z.literal("off"), z.object({ until: z.number() })]),
});
const spec = defineRouteSchemas({
  path: "/users/:id",
  query,
  body,
  params: z.object({ id: z.coerce.number() }),
  headers: z.object({ "x-trace": z.string() }),
});
type _Input = Check<Equal<z.input<typeof body>["profile"]["level"], string>>;
type _Output = Check<Equal<InferSchemaOutput<typeof body>, z.output<typeof body>>>;
type _Raw = Check<
  Equal<
    RouteParams<"users/:userId/posts/:postId">,
    { readonly userId: string; readonly postId: string }
  >
>;
type _Wildcard = Check<Equal<RouteParams<"/files/*">, { readonly "*": string }>>;
type _Union = Check<
  Equal<RouteParams<"/:id" | "/:slug">, { readonly id: string } | { readonly slug: string }>
>;
type _MixedPath = Check<
  Equal<
    RouteParams<"/:org/v1/:user/files/*">,
    { readonly org: string; readonly user: string; readonly "*": string }
  >
>;
type _PathUnion = Check<
  Equal<
    RouteParams<"/:org/:user" | "/:org/:article">,
    | { readonly org: string; readonly user: string }
    | { readonly org: string; readonly article: string }
  >
>;
type _StaticSuffix = Check<Equal<RouteParams<"/:org/:user/detail">["org"], string>>;
type _SchemaPaths = Check<
  Equal<
    RouteContext<{ path: "/:id"; query: typeof query } | { path: "/:slug" }>,
    RouteContext<{ path: "/:id"; query: typeof query }> | RouteContext<{ path: "/:slug" }>
  >
>;
type _ExplicitPath = Check<
  Equal<RouteContext<{ path: "/:fallback" }, "/:id">["params"], { readonly id: string }>
>;
const count = createSchemaAdapter(async (value, _context) => {
  type _RawValue = Check<Equal<typeof value, unknown>>;
  type _Source = Check<
    Equal<typeof _context.source, "body" | "headers" | "params" | "query" | "response">
  >;
  return { value: String(value).length };
});
const decoded = typebox(
  Type.Object({
    width: Type.Transform(Type.String()).Decode(Number).Encode(String),
  }),
);
const size = createToken<number>("size");
const extra = createToken<string>("extra");
const resource = defineController(
  { inject: [size, { token: extra, optional: true }] },
  (r, n, opt) => {
    type _Deps = Check<Equal<[typeof n, typeof opt], [number, string | undefined]>>;
    r.get("/u/:id", (ctx) => {
      type _Key = Check<Equal<keyof typeof ctx.params, "id">>;
      type _Id = Check<Equal<typeof ctx.params.id, string>>;
      type _Q = Check<Equal<typeof ctx.query, URLSearchParams>>;
      type _H = Check<Equal<typeof ctx.headers, Headers>>;
      // @ts-expect-error TS2339 Only the named parameter is present.
      void ctx.params.unknown;
      // @ts-expect-error TS2540 Route parameters are readonly.
      ctx.params.id = "new";
      // @ts-expect-error TS2339 Raw routes have no body field.
      void ctx.body;
      return ctx.json({ id: ctx.params.id, n, opt });
    }).route("GET", "/:group/files/*", (ctx) => {
      type _Path = Check<Equal<keyof typeof ctx.params, "group" | "*">>;
      return ctx.params["*"];
    });
    r.post(spec, async (ctx) => {
      type _Query = Check<Equal<typeof ctx.query, z.output<typeof query>>>;
      type _Required = Check<Equal<typeof ctx.query.active, boolean>>;
      type _Optional = Check<Equal<typeof ctx.query.q, string | undefined>>;
      type _Transformed = Check<Equal<typeof ctx.query.page, number>>;
      type _HeadersField = Check<Equal<(typeof ctx.headers)["x-trace"], string>>;
      type _ParamsField = Check<Equal<typeof ctx.params.id, number>>;
      type _RawParams = Check<Equal<typeof ctx.rawParams, Readonly<Record<string, string>>>>;
      type _RawQuery = Check<Equal<typeof ctx.searchParams, URLSearchParams>>;
      type _RawHeaders = Check<Equal<typeof ctx.requestHeaders, Headers>>;
      type _Body = Check<Equal<typeof ctx.body, z.output<typeof body>>>;
      type _Valid = Check<Equal<typeof ctx.valid.body, typeof ctx.body>>;
      type _NotAny = Check<Equal<IsAny<typeof ctx.body.profile.level>, false>>;
      // @ts-expect-error TS2322 Wire type is not the transformed query output.
      const _wrongPage: typeof ctx.query.page = "2";
      // @ts-expect-error TS2741 The tags array is required.
      const _missing: typeof ctx.query = { page: 1, active: true };
      // @ts-expect-error TS2322 Transformed JSON body level must be numeric.
      const _bad: typeof ctx.body.profile = { level: "1", label: "new" };
      // @ts-expect-error TS2339 The query schema has no unknown field.
      void ctx.query.unknown;
      if (ctx.body.mode !== "off") ctx.body.mode.until.toFixed();
      return { id: ctx.params.id, page: ctx.query.page, level: ctx.body.profile.level };
    });
    r.post("/form", { body: z.object({ file: z.file(), title: z.string().optional() }) }, (ctx) => {
      type _FileType = Check<Equal<typeof ctx.body.file, File>>;
      // @ts-expect-error TS2339 Multipart bodies are validated objects, not FormData instances.
      ctx.body.get("file");
      return { file: ctx.body.file.name, title: ctx.body.title };
    });
    r.post("/text", { body: count }, (ctx) => {
      type _Adapted = Check<Equal<typeof ctx.body, number>>;
      return ctx.body.toFixed();
    });
    r.get("/width", { query: decoded }, (ctx) => {
      type _Width = Check<Equal<typeof ctx.query.width, number>>;
      return ctx.query;
    });
    r.get({ path: "/isolated/:name", response: z.object({ name: z.string() }) }, (ctx) => {
      type _Field = Check<Equal<typeof ctx.params.name, string>>;
      // @ts-expect-error TS2339 Previous route schema must not bleed into this route.
      void ctx.query.width;
      return { name: ctx.params.name };
    });
  },
);
export const asyncHandler = (async (ctx) => ({ id: ctx.params.id })) satisfies HttpHandler<
  {},
  "/:id"
>;
type _Async = Check<Equal<ReturnType<typeof asyncHandler>, Promise<{ id: string }>>>;
type _ViaHandler = Check<Equal<ReturnType<HttpHandler>, RouteResult | Promise<RouteResult>>>;
defineController("/teams/:team", (r) => {
  r.get("/members/:id", (ctx) => {
    type _Keys = Check<Equal<keyof typeof ctx.params, "team" | "id">>;
    // @ts-expect-error TS2339 The prefix contributes team, not arbitrary keys.
    void ctx.params.typo;
    return ctx.params.team;
  });
});
const user = defineRouteSchemas({ path: "/:name", query });
const strictSpec = { path: "/s/:id", query } satisfies RouteSchemas;
defineController((r) => {
  r.get("/s/:id", strictSpec, (ctx) => {
    type _Page = Check<Equal<typeof ctx.query.page, number>>;
    return ctx.query;
  });
});
@Controller("/api")
class Users {
  @Get(user)
  find(ctx: RouteContext<typeof user>) {
    type _Name = Check<Equal<typeof ctx.params.name, string>>;
    return { name: ctx.params.name, page: ctx.query.page };
  }
  @Post(spec)
  create(ctx: RouteContext<typeof spec>) {
    return ctx.body;
  }
  // @ts-expect-error TS1241,TS1270 The decorator supplies id, but the handler requires slug.
  @Get("/:id")
  wrong(ctx: RouteContext<"/:slug">) {
    return ctx.params.slug;
  }
}
type _Find = Check<Equal<ReturnType<Users["find"]>, { name: string; page: number }>>;
HttpModule.forRoot({ controllers: [resource, Users], responseMode: "strip" });
HttpModule.forRootAsync({
  inject: [size],
  useFactory: (timeout) => {
    type _Timeout = Check<Equal<typeof timeout, number>>;
    return { timeout };
  },
});
const unregister = registerJsonSchemaConverter("custom", (_, target) => ({ title: target }));
type _Unregister = Check<Equal<typeof unregister, () => void>>;
unregister();

// @ts-expect-error TS2820 Invalid HTTP method in a closed method union.
const _method: HttpMethod = "PATCHH";
declare const router: ControllerRouteBuilder;
// @ts-expect-error TS2769 Invalid method in explicit registration.
router.route("PATCHH", "/", () => "x");
// @ts-expect-error TS2344 RouteContext expects a schema or string.
type _BadContext = RouteContext<42>;
// @ts-expect-error TS2322 Numbers are outside the public functional handler contract.
const _badHandler: HttpHandler = () => 42;
// @ts-expect-error TS2322 A synchronous symbol cannot be serialized.
const _badSymbol: HttpHandler = () => Symbol("bad");
// @ts-expect-error TS2561 Excess key in exact options object.
const _invalidOption = { timeout: 1, timout: 2 } satisfies RouteSchemas;
// @ts-expect-error TS2322 Invalid module response strategy.
HttpModule.forRoot({ responseMode: "strict" });
// @ts-expect-error TS2739 TypeBox adapter requires a TSchema, not JSON metadata.
typebox({ type: "number" });
// @ts-expect-error TS2322 The extension must return JSON Schema, not text.
registerJsonSchemaConverter("custom", () => "invalid");
// @ts-expect-error TS2322 Raw JSON is not a runtime body validator.
const _invalidSchema: RouteSchemas = { body: 123 };
// @ts-expect-error TS2769 Dependency tuple supplies number, not boolean.
defineController({ inject: [size] }, (_r, _dep: boolean) => {});
