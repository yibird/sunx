// Remaining P2/P3 probes; --gaps intentionally propagates the compiler's nonzero status.
import {
  HttpModule,
  createStateKey,
  defineContextProperty,
  defineController,
  type HttpContext,
  type ControllerRouteBuilder,
} from "@sunxjs/http";
import { z } from "zod";
declare const r: ControllerRouteBuilder;
declare const ctx: HttpContext;
const num = createStateKey<number>("n");
const result = z.object({ id: z.number() });
// @ts-expect-error B02 Raw state writes violate the typed key contract.
ctx.state.set(num, "wrong");
// @ts-expect-error B02 Explicit widening can still violate the typed key contract.
ctx.set<unknown>(num, "wrong");
// @ts-expect-error B07 Static suffix must not reopen the named key set.
r.get("/:id/detail", (c) => c.params.typo);
// @ts-expect-error B07 Static paths currently allow arbitrary keys.
r.get("/health", (c) => c.params.typo);
// @ts-expect-error B08 Conflicting built-in property name is rejected at registration.
defineContextProperty("query", num);
// @ts-expect-error B09 Setup must be synchronous.
defineController(async (b) => {
  b.get(() => "ok");
});
// @ts-expect-error B12 Invalid HTTP response map status key.
r.get("/bad-status", { response: { 700: result } }, () => ({ id: 1 }));
// @ts-expect-error B13 Injected requests may lack the native cookie extension.
r.get("/raw", (c) => c.req.cookies.get("theme"));
// @ts-expect-error B14 Fallback middleware also observes unregistered methods.
HttpModule.forRoot({
  middleware: [
    (c) =>
      c.text(
        { GET: "g", POST: "p", HEAD: "h", PATCH: "p", DELETE: "d", OPTIONS: "o", PUT: "u" }[
          c.method
        ].toUpperCase(),
      ),
  ],
});
