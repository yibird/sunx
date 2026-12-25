import { expect, test } from "bun:test";
import {
  Controller,
  Get,
  Post,
  createMetadataKey,
  createStateKey,
  createSchemaAdapter,
  defineRouteSchemas,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type HttpHandler,
  type MiddlewareInput,
  type ControllerRouteBuilder,
  defineController,
  HttpFactory,
  HttpModule,
  type RouteContext,
  type RouteSchemas,
} from "../index.ts";

const empty = createSchemaAdapter<undefined>(() => ({ value: undefined }));
const deferred = createSchemaAdapter<undefined>(async () => ({ value: undefined }));

test("validated undefined is not an absent source, including lazy valid and async fallbacks", async () => {
  const routes = defineController((r) => {
    r.get("/p/:id", { params: empty }, (c) => ({
      ok: c.params === undefined && Object.hasOwn(c.valid, "params") && c.rawParams.id === "1",
    }));
    r.get("/q", { query: empty }, (c) => ({
      ok:
        c.query === undefined &&
        Object.hasOwn(c.valid, "query") &&
        !Object.hasOwn(c.valid, "params"),
    }));
    r.get("/both/:id", { params: empty, query: empty }, (c) => ({
      ok: c.params === undefined && c.query === undefined && Object.keys(c.valid).length === 2,
    }));
    r.get("/async/:id", { params: empty, query: deferred }, (c) => ({
      ok: c.params === undefined && c.query === undefined && c.searchParams.get("q") === "ok",
    }));
    r.get("/headers", { headers: deferred }, (c) => ({
      ok: c.headers === undefined && c.requestHeaders instanceof Headers,
    }));
    r.post("/all/:id", { params: deferred, query: empty, headers: empty, body: empty }, (c) => {
      const body: { readonly body: undefined } = c;
      return {
        ok:
          c.params === undefined &&
          c.query === undefined &&
          c.headers === undefined &&
          body.body === undefined &&
          Object.hasOwn(c, "body") &&
          Object.keys(c.valid).length === 4,
      };
    });
  });
  await using app = await HttpFactory.create(
    { imports: [HttpModule.forRoot()], providers: [routes] },
    { logger: false },
  );
  for (const path of ["/p/1", "/q", "/both/1", "/async/1?q=ok", "/headers", "/all/1"]) {
    const response = await app.inject(
      path === "/all/1" ? { path, method: "POST", json: {} } : path,
    );
    expect(await response.json()).toEqual({ ok: true });
  }
});

const converted = createSchemaAdapter(() => ({ value: 1 }));
type Optional = RouteContext<{ query?: typeof converted; body: typeof converted | undefined }>;
function checkInputs(wide: RouteContext<RouteSchemas>, optional: Optional) {
  // @ts-expect-error The query may already have been validated.
  wide.query.get("x");
  // @ts-expect-error An optional schema does not guarantee a converted value.
  optional.query.toFixed();
  // @ts-expect-error The optional body can be absent.
  optional.body.toFixed();
  const query: URLSearchParams | number = optional.query;
  const value: number | undefined = optional.valid.query;
  return { query, value };
}
void checkInputs;

function checkContracts(r: ControllerRouteBuilder, dynamic: boolean) {
  const label = createMetadataKey<string>();
  const count = createMetadataKey<number>();
  r.get(
    "/ok",
    {
      metadata: [
        [label, "ok"],
        [count, 1],
      ],
    },
    () => ({ id: 1 }),
  );
  r.get(
    "/m",
    {
      metadata: [
        [label, "ok"],
        // @ts-expect-error The second entry must use its own key's payload.
        [count, "wrong"],
      ],
    },
    () => "ok",
  );
  // @ts-expect-error Controller metadata also retains the key/value relationship.
  defineController({ metadata: [[label, 42]] }, () => {});
  // @ts-expect-error Extra option must be rejected even alongside known options.
  defineRouteSchemas({ timeout: 1, qurey: converted });
  // @ts-expect-error Consistent checks for the single-object route form.
  r.get({ path: "/x", qurey: converted }, () => "ok");
  // @ts-expect-error Contradictory explicit path.
  r.route("GET", "/a", { path: "/b" }, () => "ok");
  // @ts-expect-error Unknown SSE options should not be silently ignored.
  r.sse("/s", { name: "s", timout: 1 }, () => new Response());
  // @ts-expect-error Explicit verbs must retain metadata key/value matching.
  r.route("POST", "/m", { metadata: [[count, "bad"]] }, () => "ok");
  // @ts-expect-error Options-only SSE routes reject unknown keys too.
  r.sse({ path: "/s", timout: 1 }, () => new Response());
  const path: string = dynamic ? "/a" : "/b";
  r.get(path, { path: "/a" }, () => "ok");
  r.get("/a", { path }, () => "ok");
  const _bad: HttpMiddleware = {
    // @ts-expect-error Inline objects cannot narrow the input context.
    handle(c: HttpContext & { required: string }, next) {
      c.required.toUpperCase();
      return next();
    },
  };
  const _sync: HttpMiddleware<true> = {
    sync: true,
    // @ts-expect-error Sync middleware must support direct responses.
    handle: (_c, next: HttpNext) => next(),
  };
  const legacy = (_c: HttpContext, next: HttpNext) => next().then((res) => res);
  // @ts-expect-error Functions with a dynamic sync flag cannot assume a Promise.
  const _dynamic: MiddlewareInput = Object.assign(legacy, { sync: dynamic });
  // @ts-expect-error Object registration must reject the same mismatch.
  const _mixed: MiddlewareInput = { sync: true, handle: legacy };
  const _plain: MiddlewareInput = (ctx, next) => {
    const value: Promise<Response> = next();
    return ctx.has(createStateKey()) ? value : ctx.text("ok");
  };
  interface Dto {
    id: number;
  }
  const dto: Dto = { id: 1 };
  r.get("/dto", () => dto);
  r.get("/list", async () => [dto]);
  // @ts-expect-error Promise<boolean> must not match the object branch.
  const _invalid: HttpHandler = async () => false;
  // @ts-expect-error Promise<symbol> is not a serializable result.
  r.get("/symbol", async () => Symbol());
  @Controller("/tests")
  class _C {
    // @ts-expect-error Class handlers must enforce the same return contract.
    @Get("/symbol")
    bad() {
      return Symbol();
    }
    @Post("/ok")
    async ok() {
      return dto;
    }
  }
}
void checkContracts;

test("unknown route options fail at registration even if a caller widened the type", () => {
  const source = { status: 200, qurey: converted };
  const options: RouteSchemas = source;
  expect(() =>
    defineController((r) => {
      r.get("/typo", options, () => "ok");
    }),
  ).toThrow(/qurey/);
});
