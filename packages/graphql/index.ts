// Module & Server
export { GRAPHQL_OPTIONS, GraphQLMiddleware, GraphQLModule } from "./src/module.ts";
export type { GraphQLModuleAsyncOptions, GraphQLModuleOptions } from "./src/module.ts";
export { GraphQLSchemaHost, GraphQLServer } from "./src/server.ts";
export type {
  GraphQLHttpContextLike,
  GraphQLHttpMiddleware,
  GraphQLServerOptions,
} from "./src/server.ts";

// Decorators
export {
  Args,
  ArgsType,
  Context,
  Field,
  HideField,
  Info,
  InputType,
  InterfaceType,
  Mutation,
  ObjectType,
  Parent,
  Query,
  ResolveField,
  Resolver,
  SetGraphQLMetadata,
  Subscription,
  UseGuards,
  UseInterceptors,
  createUnionType,
  registerEnumType,
} from "./src/decorators.ts";

// Mapped types
export { IntersectionType, OmitType, PartialType, PickType } from "./src/mapped-types.ts";

// Scalars
export {
  DateTime,
  Float,
  ID,
  Int,
  JSONObject,
  createDateTimeScalar,
  createJSONScalar,
} from "./src/scalars.ts";
export type { GraphQLScalarToken } from "./src/scalars.ts";

// Metadata types
export type {
  ArgOptions,
  EnumOptions,
  EnumValueOptions,
  FieldOptions,
  GraphQLGuardInput,
  GraphQLGuardLike,
  GraphQLInterceptorInput,
  GraphQLInterceptorLike,
  InterfaceTypeOptions,
  NullableOption,
  StandardSchemaLike,
  SubscriptionOptions,
  TypeOptions,
  UnionToken,
  UnionTypeOptions,
} from "./src/metadata.ts";

// Schema builder types
export type { SchemaFirstResolversMap } from "./src/schema-builder.ts";

// Context
export { createGraphQLContext } from "./src/context.ts";
export type { GqlExecutionContext, GraphQLContext, GraphQLRouteInfo } from "./src/context.ts";

// PubSub & Loader
export { PubSub } from "./src/pubsub.ts";
export type { PubSubOptions } from "./src/pubsub.ts";
export { Loader, defineLoader } from "./src/loader.ts";
export type {
  LoaderBatchFn,
  LoaderBatchResult,
  LoaderDefinition,
  LoaderOptions,
} from "./src/loader.ts";

// Limits & Cache
export {
  DocumentCache,
  complexityLimit,
  depthLimit,
  noIntrospection,
  parseBodySize,
} from "./src/limits.ts";

// HTTP & WS transports
export {
  createGraphQLSseResponse,
  negotiateResponseContentType,
  parseGraphQLHttpRequest,
  readBoundedBody,
  renderGraphiQLResponse,
} from "./src/http-transport.ts";
export type { GraphiQLOptions, ParsedGraphQLRequest } from "./src/http-transport.ts";
export { createGraphQLWsHandler } from "./src/ws-transport.ts";
export type { BunWebSocketLike, GraphQLWsHandler } from "./src/ws-transport.ts";

// Errors & Events
export {
  GraphQLConfigurationError,
  GraphQLModuleError,
  GraphQLProtocolError,
  GraphQLSchemaError,
  errorCode,
  formatGraphQLError,
} from "./src/errors.ts";
export type { FormatErrorOptions, GraphQLErrorMapper, GraphQLFormatErrorFn } from "./src/errors.ts";

export { GRAPHQL_EVENTS } from "./src/events.ts";
export type {
  GraphQLEventName,
  GraphQLEventPayloadMap,
  GraphQLOperationCompletedEvent,
  GraphQLOperationFailedEvent,
  GraphQLOperationStartedEvent,
  GraphQLSchemaBuiltEvent,
  GraphQLSubscriptionCompletedEvent,
  GraphQLSubscriptionStartedEvent,
} from "./src/events.ts";
