import {
  Controller,
  createStateKey,
  defineController,
  Get,
  HttpError,
  Post,
  type ControllerRouteBuilder,
  type HttpContext,
  type HttpHandler,
  type HttpMiddleware,
  type HttpMiddlewareFn,
  type RouteContext,
} from "@sunxjs/http";
import { z } from "zod";

const actor = createStateKey<{ id: string }>("actor");
const actorMiddleware: HttpMiddlewareFn = (ctx, next) => {
  ctx.set(actor, { id: "42" });
  const promise: Promise<Response> = next();
  return promise;
};
const result = z.object({ count: z.number() });
const schema = {
  query: z.object({ page: z.coerce.number() }),
  headers: z.object({ "x-client": z.string() }),
  body: z.object({ name: z.string(), count: z.number() }),
};
function consume(value: { id: string }) {
  return value.id;
}

const mapped = {
  responseMode: "validate",
  response: {
    "200": z.object({ count: z.string().transform(Number).pipe(z.number()) }),
    201: z.object({ created: z.string() }),
    202: z.object({ job: z.string() }),
    400: z.object({ error: z.string() }),
  },
} as const;
const accepted = { ...mapped, status: 202 } as const;
export const MappedRoutes = defineController("/counts", (r) => {
  const submit: HttpHandler<typeof accepted> = async () => ({ job: "queued" });
  r.get("/", mapped, () => ({ count: "42" }));
  const create: HttpHandler<typeof mapped, "/", "POST"> = async () => ({ created: "item" });
  r.post({ path: "/", ...mapped }, create);
  r.route("POST", { path: "/queue", ...accepted }, submit);
  r.get("/error", { ...mapped, status: 400 }, () => ({ error: "invalid" }));
  // @ts-expect-error Returning the documented 400 body on POST still validates against 201.
  r.post({ path: "/wrong-status", ...mapped }, async () => ({ error: "invalid" }));
});
export const mappedCases = [
  ["GET", "/counts", 200, { count: 42 }],
  ["POST", "/counts", 201, { created: "item" }],
  ["POST", "/counts/queue", 202, { job: "queued" }],
  ["GET", "/counts/error", 400, { error: "invalid" }],
] as const;

// Type-only calls include intentionally invalid registrations.
function checkRoutes(r: ControllerRouteBuilder) {
  r.post("/teams/:team/users/:id", schema, (ctx) => {
    const id: string = ctx.params.id;
    const team: string = ctx.params.team;
    const page: number = ctx.query.page;
    const count: number = ctx.body.count;
    const client: string = ctx.headers["x-client"];
    const raw: Headers = ctx.req.headers;
    // @ts-expect-error Unknown path parameter on an exact terminal path.
    void ctx.params.userId;
    // @ts-expect-error Coerced query is numeric.
    ctx.query.page satisfies string;
    // @ts-expect-error A validated header object is not Headers.
    ctx.headers.get("x-client");
    // @ts-expect-error Required body name is absent.
    void ({ count: 1 } satisfies typeof ctx.body);
    // @ts-expect-error Wrong type for a known field.
    ctx.body.count.toUpperCase();
    return { id, team, page, count, client, agent: raw.get("user-agent") };
  });
  r.get("/plain", (ctx) => {
    const query: URLSearchParams = ctx.query;
    // @ts-expect-error No body inherited from the previous route.
    void ctx.body;
    // @ts-expect-error No application-specific property.
    void ctx.actor;
    // @ts-expect-error Wrong shape for the state key.
    ctx.set(actor, { id: 42 });
    // @ts-expect-error Guard execution is not guaranteed by the key alone.
    consume(ctx.get(actor));
    return query.get("q");
  });
  // @ts-expect-error Missing handler.
  r.get("/missing");
  // @ts-expect-error Numeric handler return is not a RouteResult.
  r.get("/number", () => 42);
  // @ts-expect-error A plain configuration is not a validator.
  r.post("/invalid", { body: { type: "object" } }, () => "ok");
  // @ts-expect-error A handler cannot require a numeric ctx.
  r.get("/wrong", (ctx: number) => String(ctx));
  // @ts-expect-error Unrelated path parameter.
  r.get("/items/:id", (ctx: RouteContext<"/:other">) => ctx.params.other);
  r.get("/items/:id", { middleware: [actorMiddleware] }, (ctx) => {
    const exact: string = ctx.params.id;
    return exact;
  });
  r.get({ path: "/exact/:id", middleware: [actorMiddleware] }, (ctx) => {
    const exact: string = ctx.params.id;
    return exact;
  });
  const read: HttpHandler<{}, "/stored/:id"> = (ctx) => ctx.params.id;
  r.get("/stored/:id", { middleware: [actorMiddleware] }, read);
  const checked = { response: result, responseMode: "validate" } as const;
  const count: HttpHandler<typeof checked> = async () => ({ count: 1 });
  r.route("GET", { path: "/count", ...checked }, count);
  const create: HttpHandler<typeof mapped, "/", "POST"> = () => ({ created: "ok" });
  r.post("/", mapped, create);
  // @ts-expect-error The 201 return type is incompatible with the GET 200 response.
  r.get("/", mapped, create);
  // @ts-expect-error A method-aware standalone POST cannot return the error DTO.
  const problem: HttpHandler<typeof mapped, "/", "POST"> = () => ({ error: "invalid" });
  // @ts-expect-error Explicit 202 overrides the POST default, even for async handlers.
  const badJob: HttpHandler<typeof accepted, "/", "POST"> = async () => ({ created: "ok" });
  const fallback: HttpHandler<typeof mapped, "/", "GET"> = () => null;
  r.get("/", mapped, fallback);
  const implicit = { ...mapped, status: undefined };
  r.post("/ok", implicit, create);
  // @ts-expect-error Explicit undefined uses the same POST default as an omitted status.
  r.post("/bad", implicit, () => ({ error: "wrong" }));
  // @ts-expect-error The standalone handler must also satisfy the 201 schema.
  const wrongDefault: HttpHandler<typeof implicit, "/", "POST"> = () => ({ count: "1" });
  void [problem, badJob, wrongDefault];
  // @ts-expect-error Validated response requires a numeric count.
  r.get("/declared", { response: result, responseMode: "validate" }, () => ({ count: "no" }));
  // @ts-expect-error GET takes the transform input; OpenAPI describes its output.
  r.get("/wrong-input", mapped, () => ({ count: 42 }));
  // @ts-expect-error Explicit route methods select the default too.
  r.route("POST", "/wrong-default", mapped, () => ({ count: "42" }));
  // @ts-expect-error Explicit 202 takes precedence over POST's default 201.
  r.route("POST", { path: "/wrong-override", ...accepted }, () => ({ created: "item" }));
  // @ts-expect-error Standalone handlers can select an explicit status without a method.
  const wrong: HttpHandler<typeof accepted> = () => ({ error: "invalid" });
  void wrong;
  const shared = (routes: ControllerRouteBuilder) => routes.get("/info", () => "ok");
  defineController("/static", shared);
  defineController({ path: "/org/:org" }, shared);
  defineController<readonly []>({ path: "/manual", inject: [] }, shared);
  defineController({ name: "Root" }, (routes) => {
    // @ts-expect-error An omitted prefix adds no parameters.
    routes.get("/info", (ctx) => ctx.params.unknown);
  });
  defineController("/org/:org", (routes) => {
    routes
      .get("/info", (ctx) => ctx.params.org satisfies string)
      .get({ path: "/:id" }, (ctx) => {
        // @ts-expect-error Only the controller and route parameters are known.
        void ctx.params.typo;
        return [ctx.params.org, ctx.params.id] satisfies [string, string];
      });
  });
  // @ts-expect-error Static paths have no named parameters.
  r.get("/static", (ctx) => ctx.params.typo);
  // @ts-expect-error A static suffix does not add arbitrary parameter keys.
  r.get("/items/:id/details", (ctx) => ctx.params.typo);
  // @ts-expect-error Metadata alone does not add path parameters.
  r.get("/meta", { metadata: [] }, (ctx) => ctx.params.typo);
}

@Controller("/users")
class Detached {
  // @ts-expect-error Decorator and annotation disagree about id.
  @Get("/:id")
  read(ctx: RouteContext<"/:other">) {
    return ctx.params.other;
  }
  // @ts-expect-error The decorator selects 201, not the error schema.
  @Post("/wrong", mapped)
  create() {
    return { error: "invalid" };
  }
}

function boundaries(
  ctx: HttpContext,
  err: HttpError,
  next: Parameters<HttpMiddleware<true>["handle"]>[1],
) {
  // @ts-expect-error Synchronous downstream can return a Response.
  const pending: Promise<Response> = next();
  ctx.json({}, { headers: err.toHeaders() });
  return pending;
}
void checkRoutes;
void Detached;
void boundaries;
