// @sunxjs/transform-ignore
export { defineController } from "./define-controller.ts";
export type {
  ControllerClassDecorator,
  ControllerRouteBuilder,
  DefineControllerOptions,
  DefinedController,
  ExplicitVerbMethod,
  FunctionalRouteOptions,
  MetadataEntry,
  RouteMethodDecorator,
  RouteVerbMethod,
  SseRouteMethod,
} from "./define-controller.ts";
export { canElideContext, discoverController, ELIDE_CONTEXT_METADATA } from "./discovery.ts";
export {
  compileRouteMatcher,
  EMPTY_ROUTE_MATCHER,
  lastMatchedParams,
  matchCompiledRoute,
  matchRouteFast,
  type CompiledRouteMatcher,
  type RouteMatch,
} from "./matcher.ts";
export { canonicalRoutePath, joinRoutePath, normalizePrefix } from "./path.ts";
export {
  buildSerializedJsonResponse,
  html,
  json,
  noContent,
  normalizeResult,
  prepareResponseHeaders,
  redirect,
  text,
  type PreparedResponseHeaders,
} from "./response.ts";
export {
  defineRouteSchemas,
  type DiscoverControllerOptions,
  type DiscoveredRoute,
  type HttpHandler,
  type InferSchemaOutput,
  type RouteContext,
  type RouteParams,
} from "./types.ts";
