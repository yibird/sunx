import { Config, Module, createApp, createToken, defineModule, provideFactory } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpFactory,
  HttpModule,
  Post,
  Sse,
  createMetadataKey,
  createStateKey,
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

// Wave 3 M06 (B02): Context state.set & ctx.set<unknown> preserve typed StateKey contract while allowing plain symbols.
declare const stateCtx: HttpContext;
const numKey = createStateKey<number>("num");
const plainSym = Symbol("plain");
stateCtx.state.set(numKey, 42);
const _typedStateVal = stateCtx.state.get(numKey);
type _TypedStateCheck = Check<Equal<typeof _typedStateVal, number | undefined>>;
stateCtx.state.set(plainSym, "anything");
const _plainStateVal = stateCtx.state.get(plainSym);
type _PlainStateCheck = Check<Equal<typeof _plainStateVal, unknown>>;
stateCtx.set(numKey, 100);
// @ts-expect-error TS2769 B02 Raw state writes violate the typed key contract.
stateCtx.state.set(numKey, "wrong");
// @ts-expect-error TS2345 B02 Explicit widening cannot violate the typed key contract.
stateCtx.set<unknown>(numKey, "wrong");

// Wave 3 M09 (B09): defineController setup rejects async/Promise-returning callbacks, keeps sync & chained forms.
defineController((b) => {
  b.get("/ok", () => "ok");
});
defineController("/chain", (b) => b.get("/ok", () => "ok"));
// @ts-expect-error TS2345 B09 Setup must be synchronous.
defineController(async (b) => {
  b.get(() => "ok");
});
// @ts-expect-error TS2769 B09 Prefixed setup must be synchronous.
defineController("/bad", async (b) => {
  b.get(() => "ok");
});
// @ts-expect-error TS2769 B09 Options setup must be synchronous.
defineController({ path: "/bad" }, async (b) => {
  b.get(() => "ok");
});

// Wave 3 H07 & M09: createApp / HttpFactory.create check inline module object literals, raw factories, and constructor-arg classes.
const NUM_TOK = createToken<number>("num");
const STR_TOK = createToken<string>("str");
class MyConfig extends Config<{ readonly port: number }> {}
@Module({ providers: [{ provide: NUM_TOK, useValue: 1 }] })
class ValidModClass {}
@Module({ providers: [{ provide: NUM_TOK, useValue: 2 }] })
class ReportsModule {
  constructor(public name: string) {}
}
const okFactory = provideFactory({
  provide: NUM_TOK,
  inject: [STR_TOK] as const,
  useFactory: (s) => s.length,
});
createApp(ValidModClass);
createApp(ReportsModule);
defineModule({ imports: [ReportsModule] });
createApp<MyConfig>(ValidModClass);
createApp({ module: ValidModClass, providers: [okFactory] });
createApp({
  providers: [
    { provide: STR_TOK, useValue: "hi" },
    { provide: NUM_TOK, inject: [STR_TOK], useFactory: (s: string) => s.length },
  ],
});
// @ts-expect-error TS2322,TS2322 H07 createApp inline object literal rejects token<number> useValue: string.
createApp({ providers: [{ provide: NUM_TOK, useValue: "bad" }] });
void HttpFactory.create({
  imports: [HttpModule.forRoot()],
  // @ts-expect-error TS2322,TS2322 H07 HttpFactory.create inline object literal rejects token<number> useValue: string.
  providers: [{ provide: NUM_TOK, useValue: "bad" }],
});
defineModule({
  // @ts-expect-error TS2322 H07 Raw factory inject parameter mismatch.
  providers: [{ provide: NUM_TOK, inject: [STR_TOK], useFactory: (n: number) => n }],
});
// @ts-expect-error TS2322 H07 Raw factory return value mismatch.
createApp({ providers: [{ provide: NUM_TOK, inject: [STR_TOK], useFactory: (s: string) => s }] });
createApp({
  providers: [
    {
      provide: NUM_TOK,
      inject: [{ token: STR_TOK, optional: true }],
      // @ts-expect-error TS2322 H07 Raw factory optional dependency must accept undefined.
      useFactory: (s: string) => s.length,
    },
  ],
});
