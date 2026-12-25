import {
  Controller,
  Get,
  Post,
  Sse,
  createMetadataKey,
  defineController,
  defineRouteSchemas,
  type ControllerRouteBuilder,
  type HttpContext,
  type HttpHandler,
  type HttpMiddleware,
  type HttpNext,
  type MiddlewareInput,
  type RouteSchemas,
} from "@sunxjs/http";
import { z } from "zod";
import type { Check, Equal } from "./exports.js";

declare const r: ControllerRouteBuilder;
const mode = createMetadataKey<string>("mode");
const result = z.object({ id: z.number() });
const byStatus = { 200: z.object({ ok: z.boolean() }), 201: result };
// @ts-expect-error TS2339 B07 Static suffixes do not reopen the named key set.
r.get("/:id/detail", (c) => c.params.typo);
// @ts-expect-error TS2339 B07 Static paths do not supply arbitrary keys.
r.get("/health", (c) => c.params.typo);
// @ts-expect-error TS2322 B01 Route metadata must match its key.
r.get("/m", { metadata: [[mode, 42]] }, () => "ok");
// @ts-expect-error TS2769 B01 Controller metadata must check the same pair.
defineController({ metadata: [[mode, false]] }, () => {});
export const narrow: HttpMiddleware = {
  // @ts-expect-error TS2322 B03 No guarantee of this field.
  handle(c: HttpContext & { required: string }, next) {
    c.required.toUpperCase();
    return next();
  },
};
export const sync: HttpMiddleware<true> = {
  sync: true,
  // @ts-expect-error TS2322 B04 next may return a Response.
  handle(_, next: HttpNext) {
    return next().then((res) => res);
  },
};
const legacy = (c: HttpContext, next: HttpNext) => next().then(() => c.text("ok"));
// @ts-expect-error TS2322 B04 A marked function cannot require a Promise either.
const _marked: MiddlewareInput = Object.assign(legacy, { sync: true });
const _normal: MiddlewareInput = (c, next) => {
  type _Context = Check<Equal<typeof c, HttpContext>>;
  type _Next = Check<Equal<typeof next, HttpNext>>;
  return next().then((res) => res);
};
// @ts-expect-error TS2322 B05 Extra key alongside a valid key.
r.get("/typo", { status: 200, timout: 25 }, () => "ok");
// @ts-expect-error TS2322 B05 Unknown schema source.
defineRouteSchemas({ path: "/typo", qurey: result });
// @ts-expect-error TS2345 B05 Conflicting path sources.
r.get("/a", { path: "/b" }, () => "ok");
// @ts-expect-error TS2322 B05 Verb decorators use the same option checks.
Get("/a", { status: 201, qurey: result });
// @ts-expect-error TS2769 B05 SSE must check options too.
Sse({ path: "/a", qurey: result });
// @ts-expect-error TS2322 B06 Incorrect synchronous input to a validated response.
r.get("/bad", { response: result, responseMode: "validate" }, () => ({ id: "x" }));
const options = defineRouteSchemas({ status: 201, responseMode: "validate", response: byStatus });
// @ts-expect-error TS2322 B06 Status 201 must select the matching schema.
r.post("/bad", options, async () => ({ ok: true }));
// @ts-expect-error TS2322 B06 POST defaults to 201 for explicit route registration.
r.route("POST", "/bad", { responseMode: "validate", response: byStatus }, () => ({ ok: true }));
const wide: RouteSchemas = { query: z.object({ id: z.coerce.number() }) };
// @ts-expect-error TS18046 B10 Widened query requires narrowing.
r.get("/wide", wide, (c) => c.query.get("id"));
declare const enabled: boolean;
// @ts-expect-error TS2339 B10 A conditional schema may be absent.
r.get("/maybe", { query: enabled ? result : undefined }, (c) => c.query.id.toFixed());
@Controller("/class")
export class Example {
  // @ts-expect-error TS1241,TS1270 B11 Invalid decorated result.
  @Get("/symbol")
  bad() {
    return Symbol("x");
  }
  // @ts-expect-error TS1241,TS1270 B06 POST defaults to 201 for decorators.
  @Post("/wrong", { responseMode: "validate", response: byStatus })
  async wrong() {
    return { ok: true };
  }
}
// @ts-expect-error TS2322 B11 Promise must not bypass RouteResult.
export const badAsync: HttpHandler = async () => false;
// @ts-expect-error TS2769 B11 A Promise of a symbol is not serializable.
r.get("/async-symbol", async () => Symbol("x"));
const parse = z.object({ id: z.string().transform(Number) });
r.get("/convert", { response: parse, responseMode: "validate" }, () => ({ id: "7" }));
// @ts-expect-error TS2322 The handler supplies validation input, not parsed output.
r.get("/wrong", { response: parse, responseMode: "validate" }, () => ({ id: 7 }));
r.post("/override", { status: 200, response: byStatus, responseMode: "validate" }, () => ({
  ok: true,
}));
r.get("/empty", { status: 204, response: result, responseMode: "validate" }, () => ({ other: 1 }));
r.get("/none", { response: result, responseMode: "none" }, () => ({ other: 1 }));
r.get("/unmapped", { status: 202, response: byStatus, responseMode: "validate" }, () => ({
  other: 1,
}));
