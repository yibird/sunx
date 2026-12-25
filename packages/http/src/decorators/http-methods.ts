// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import type {
  CheckedOptions,
  HandlerResult,
  HandlerReturn,
  RouteContext,
} from "../routing/types.ts";
import type { HttpMethod } from "../types.ts";
import { assertRouteSchemas } from "../validation/schema.ts";
import type { RouteSchemas } from "../validation/types.ts";
import { markRoute } from "./metadata.ts";
import { isArray, isString } from "@sunxjs/core/internal";

export function registerRoute<H>(
  method: HttpMethod,
  path: string,
  schemas: RouteSchemas | undefined,
  sse: boolean,
  value: H,
  ctx: ClassMethodDecoratorContext,
): H {
  if (!isString(ctx.name)) {
    throw new HttpDefinitionError(
      `${sse ? "SSE" : "HTTP route"} handlers must use a string method name.`,
    );
  }
  assertRouteSchemas(schemas);
  if (schemas?.path !== undefined && schemas.path !== path) {
    throw new HttpDefinitionError(
      `Route path "${path}" conflicts with schemas.path "${schemas.path}".`,
    );
  }
  markRoute(value as unknown as Function, { method, path, schemas, sse, handlerName: ctx.name });
  return value;
}

export function resolveDecoratorArgs(
  label: string,
  pathOrSchemas: string | RouteSchemas,
  maybeSchemas?: RouteSchemas,
): { readonly path: string; readonly schemas: RouteSchemas | undefined } {
  if (isString(pathOrSchemas)) {
    return { path: pathOrSchemas, schemas: maybeSchemas };
  }
  if (pathOrSchemas && typeof pathOrSchemas === "object" && !isArray(pathOrSchemas)) {
    if (maybeSchemas !== undefined) {
      throw new HttpDefinitionError(`${label}(schemas) does not accept a second argument.`);
    }
    if (!isString(pathOrSchemas.path)) {
      throw new HttpDefinitionError(
        `Single-argument ${label}(schemas) requires a string "path" property.`,
      );
    }
    return { path: pathOrSchemas.path, schemas: pathOrSchemas };
  }
  throw new HttpDefinitionError(
    `${label}() expects a path string or a route schemas object with a "path" property.`,
  );
}

type DecorateHandler<S extends RouteSchemas, Path extends string, Status extends number> = <
  H extends (ctx: RouteContext<S, Path>) => HandlerReturn<HandlerResult<S, Status> | void>,
>(
  value: H,
  meta: ClassMethodDecoratorContext,
) => H;

export interface VerbDecorator<Status extends number = number> {
  <const S extends RouteSchemas & { readonly path: string }>(
    schemas: CheckedOptions<S>,
  ): DecorateHandler<S, S["path"], Status>;
  <const Path extends string = "/", const S extends RouteSchemas = {}>(
    path?: Path,
    schemas?: CheckedOptions<S, RouteSchemas, Path>,
  ): DecorateHandler<S, Path, Status>;
}

const verb = <M extends HttpMethod>(method: M): VerbDecorator<M extends "POST" ? 201 : 200> => {
  const label = `@${method[0]}${method.slice(1).toLowerCase()}`;
  return ((pathOrSchemas: string | RouteSchemas = "/", maybeSchemas?: RouteSchemas) => {
    const { path, schemas } = resolveDecoratorArgs(label, pathOrSchemas, maybeSchemas);
    return <H>(value: H, ctx: ClassMethodDecoratorContext): H =>
      registerRoute(method, path, schemas, false, value, ctx);
  }) as VerbDecorator<M extends "POST" ? 201 : 200>;
};

export const Get = verb("GET");
export const Post = verb("POST");
export const Put = verb("PUT");
export const Patch = verb("PATCH");
export const Delete = verb("DELETE");
export const Head = verb("HEAD");
export const Options = verb("OPTIONS");
