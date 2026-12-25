import {
  createStateKey,
  createMetadataKey,
  defineContextProperty,
  defineController,
  HttpModule,
  Middleware,
  Controller,
  Get,
  SetMetadata,
  type HttpApp,
  type HttpContext,
  type HttpMiddleware,
  type HttpMiddlewareFn,
  type HttpNext,
  type RouteContext,
  type StateKey,
  type MetadataEntry,
} from "@sunxjs/http";
import type { Check, Equal, IsAny } from "./exports.js";

type _EntryValue = Check<Equal<IsAny<MetadataEntry[1]>, false>>;

type User = { id: string; role: "admin" | "member" };
const user = createStateKey<User>("profile");
const trace = createStateKey<number>("trace");
const label = createMetadataKey<string>("label");
declare module "@sunxjs/http" {
  interface HttpContext {
    readonly profile?: User;
  }
}
defineContextProperty("profile", user);
const auth: HttpMiddlewareFn = (ctx, next) => {
  type _Raw = Check<Equal<typeof ctx.query, URLSearchParams>>;
  type _RawHeader = Check<Equal<typeof ctx.headers, Headers>>;
  type _Before = Check<Equal<typeof ctx.profile, User | undefined>>;
  ctx.set(user, { id: "u1", role: "admin" });
  // @ts-expect-error TS2339 No body before validation.
  void ctx.body;
  const pending: Promise<Response> = next();
  return pending;
};
const timer: HttpMiddleware<true> = {
  sync: true,
  handle(ctx, next) {
    const _value = ctx.get(user);
    type _Prior = Check<Equal<typeof _value, User | undefined>>;
    ctx.set(trace, 7);
    const result = next();
    type _Next = Check<Equal<typeof result, Response | Promise<Response>>>;
    // @ts-expect-error TS2322 A synchronous downstream need not return a Promise.
    const _onlyPromise: Promise<Response> = result;
    return result;
  },
};
HttpModule.forRoot({ middleware: [auth, timer] });
declare const app: HttpApp;
const _chain = app.use(timer, auth);
type _Chain = Check<Equal<typeof _chain, HttpApp>>;
defineController({ middleware: [timer] }, (r) => {
  r.get("/profile", { middleware: [auth, timer] }, (ctx) => {
    const current = ctx.get(user);
    const time = ctx.get(trace);
    type _Both = Check<
      Equal<[typeof current, typeof time], [User | undefined, number | undefined]>
    >;
    type _Profile = Check<Equal<typeof ctx.profile, User | undefined>>;
    // @ts-expect-error TS2339 Unknown property on the inferred user.
    void current?.invalid;
    // @ts-expect-error TS2540 Context accessor is readonly.
    ctx.profile = current;
    return { id: current?.id, role: current?.role, time };
  });
  r.get("/optional", { middleware: Math.random() ? [auth] : [] }, (ctx) => {
    // @ts-expect-error TS18048 Optional middleware cannot establish presence.
    return ctx.profile.id;
  });
  r.get("/none", (ctx) => {
    type _Absent = Check<Equal<typeof ctx.profile, User | undefined>>;
    // @ts-expect-error TS2339 Registering a getter alone does not declare a TS property.
    return ctx.onlyRuntime;
  });
});
@Controller("/class")
@Middleware(timer)
export class Profiles {
  @Get("/")
  @Middleware(auth)
  @SetMetadata(label, "ok")
  show(ctx: RouteContext) {
    const name = ctx.route.metadata.get(label);
    type _Label = Check<Equal<typeof name, string | undefined>>;
    return { id: ctx.profile?.id, name };
  }
}
declare const ctx: HttpContext;
defineContextProperty("onlyRuntime", trace);
// @ts-expect-error TS2345 Untyped symbol cannot register a context extension.
defineContextProperty("bad", Symbol("bad"));
// @ts-expect-error TS2345 Wrong value type in the normal typed write API.
ctx.set(trace, "wrong");
// @ts-expect-error TS2322 Branded state and metadata keys are not interchangeable.
const _wrongKey: StateKey<string> = label;
// @ts-expect-error TS2322 An explicitly parameterized tuple checks the value.
const _entry: MetadataEntry<string> = [label, 42];
// @ts-expect-error TS2322 Middleware must return a Response or promise of one.
const _invalid: HttpMiddlewareFn = () => "plain";
// @ts-expect-error TS2345 Wrong middleware context.
app.use((_ctx: number, next: HttpNext) => next());
// @ts-expect-error TS2345 Middleware is not a numeric DI token.
app.use(123);
// @ts-expect-error TS2554 Next cannot carry arbitrary context.
const _misuse: HttpMiddlewareFn = (_ctx, next) => next({ user: "u" });
