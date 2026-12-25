import {
  defineController,
  type ControllerRouteBuilder,
  type HttpApp,
  type HttpMethod,
  type RouteParams,
  type HttpContext,
  type InferSchemaOutput,
} from "@sunxjs/http";
import type { BunRequest } from "bun";
// @ts-expect-error TS2305 Internal runtime class is not a root export.
export type { RequestContext } from "@sunxjs/http";
// @ts-expect-error TS2307 An existing .d.ts file is not a supported subpath.
export type { DiscoveredRoute } from "@sunxjs/http/dist/src/routing/types.js";
// @ts-expect-error TS2305 Optional adapter belongs to the subpath.
export { typebox } from "@sunxjs/http";

export type Equal<A, B> =
  (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
export type Check<T extends true> = T;
export type IsAny<T> = 0 extends 1 & T ? true : false;

type _RequestType = Check<Equal<HttpContext["req"], BunRequest>>;
type _Output = Check<Equal<ReturnType<HttpApp["inject"]>, Promise<Response>>>;
type _Method = Check<
  Equal<HttpMethod, "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS">
>;
type _Unknown = Check<Equal<InferSchemaOutput<{}>, unknown>>;
type _Params = Check<Equal<RouteParams<string>, Readonly<Record<string, string>>>>;
type _Route = Check<Equal<ReturnType<ControllerRouteBuilder["get"]>, ControllerRouteBuilder>>;

defineController((r) => {
  r.get("/:id", (ctx) => ctx.params.id);
});
