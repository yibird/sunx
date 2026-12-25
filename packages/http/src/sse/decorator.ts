// @sunxjs/transform-ignore
import { registerRoute, resolveDecoratorArgs } from "../decorators/http-methods.ts";
import type { CheckedOptions, RouteContext } from "../routing/types.ts";
import type { RouteSchemas } from "../validation/index.ts";
import type { SseResult } from "./stream.ts";

export function Sse<const S extends RouteSchemas & { readonly path: string }>(
  schemas: CheckedOptions<S>,
): <H extends (ctx: RouteContext<S, S["path"]>) => SseResult | Promise<SseResult>>(
  value: H,
  meta: ClassMethodDecoratorContext,
) => H;
export function Sse<const Path extends string = "/", const S extends RouteSchemas = {}>(
  path?: Path,
  schemas?: CheckedOptions<S, RouteSchemas, Path>,
): <H extends (ctx: RouteContext<S, Path>) => SseResult | Promise<SseResult>>(
  value: H,
  meta: ClassMethodDecoratorContext,
) => H;
export function Sse(pathOrSchemas: string | RouteSchemas = "/", maybeSchemas?: RouteSchemas) {
  const { path, schemas } = resolveDecoratorArgs("@Sse", pathOrSchemas, maybeSchemas);
  return <H extends (ctx: RouteContext<any, string>) => SseResult | Promise<SseResult>>(
    value: H,
    meta: ClassMethodDecoratorContext,
  ): H => registerRoute("GET", path, schemas, true, value, meta);
}
