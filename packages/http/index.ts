/**
 * `@sunx/http` 唯一受兼容性保护的公共包根入口。
 * 所有运行期内部实现（如 `RequestContext`、`RequestTracker`、`composeMiddleware` 等）均不在此导出。
 */

// 模块接入与自动发现辅助
export { HttpModule } from "./src/module/http-module.ts";
export { controllersFromModules } from "./src/module/controllers.ts";
export type {
  ControllerEntry,
  ControllerInput,
  GatewayEntry,
  GatewayInput,
  HttpModuleAsyncOptions,
  HttpModuleOptions,
  HttpShutdownOptions,
  MiddlewareEntry,
  MiddlewareInput,
} from "./src/module/options.ts";

// 应用启动工厂与便捷入口
export { HttpFactory } from "./src/application.ts";
export type {
  HttpApp,
  HttpFactoryOptions,
  ListeningHttpServer,
  ShutdownHooksOptions,
} from "./src/application.ts";
export { serve } from "./src/serve.ts";
export type { ServeOptions } from "./src/serve.ts";

// 服务器实例与监听设置
export { HttpServer } from "./src/server/http-server.ts";
export type { HttpServerState, InjectRequestOptions } from "./src/server/http-server.ts";
export type { HttpServerSettings, TrustedProxiesOption } from "./src/server/settings.ts";

// 路由声明、元数据、类型视图与响应构造器
export {
  Controller,
  Delete,
  Get,
  Head,
  Options,
  Patch,
  Post,
  Put,
  Sse,
  UseMiddleware,
  defineController,
} from "./src/route/decorators.ts";
export type {
  ControllerExcludeRule,
  ControllerOptions,
  ExplicitControllerDefinition,
  ExplicitRoute,
} from "./src/route/decorators.ts";
export { describeController } from "./src/route/describe.ts";
export type { DescribeControllerOptions } from "./src/route/describe.ts";
export { defineRouteSchemas } from "./src/route/input.ts";
export type { HttpHandler, InferSchemaOutput, Input, RouteParams } from "./src/route/input.ts";
export { createMetadataKey, SetMetadata } from "./src/route/metadata.ts";
export { createStateKey } from "./src/context/context.ts";
export { html, json, noContent, redirect, text } from "./src/route/responses.ts";

// 内置零依赖生产中间件
export {
  bodyLimit,
  cors,
  csrf,
  etag,
  healthCheck,
  rateLimit,
  securityHeaders,
} from "./src/middleware/builtin.ts";
export type {
  BodyLimitOptions,
  CorsOptions,
  CorsOriginOption,
  CsrfDoubleSubmitOptions,
  CsrfOptions,
  EtagOptions,
  HealthCheckFn,
  HealthCheckOptions,
  HstsOptions,
  RateLimitConsumeResult,
  RateLimitOptions,
  RateLimitStore,
  SecurityHeadersOptions,
} from "./src/middleware/builtin.ts";

// Cookie 管理
export { CookieJar } from "./src/cookies.ts";
export type { CookieOptions, CookieSecret } from "./src/cookies.ts";

// HTTP 状态码与错误处理
export { defaultStatusFor, HttpStatus, HttpStatusText } from "./src/error/status.ts";
export type {
  HttpStatusCode,
  HttpStatusName,
  HttpStatusReason,
  HttpStatusTextMap,
} from "./src/error/status.ts";

export {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HTTP_ERROR_CODES,
  HttpDefinitionError,
  HttpError,
  HttpShutdownTimeoutError,
  HttpValidationError,
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UnauthorizedError,
  UnprocessableEntityError,
} from "./src/error/errors.ts";
export type { HttpErrorCode, HttpErrorOptions } from "./src/error/errors.ts";
export { ErrorFilter } from "./src/error/filter.ts";
export type { ErrorFilterClass, ErrorFilterOptions } from "./src/error/filter.ts";

// 输入校验协议（Standard Schema v1 与 SchemaAdapter）
export { createSchemaAdapter } from "./src/validation/schema.ts";
export type {
  HttpSchema,
  HttpValidationIssue,
  JsonSchema,
  MultipartLimits,
  RouteInputJsonSchemaReport,
  RouteInputJsonSchemas,
  RouteSchemas,
  SchemaAdapter,
  SchemaContext,
  SchemaFailure,
  SchemaIssue,
  SchemaPathSegment,
  SchemaResult,
  SchemaSource,
  SchemaSuccess,
  StandardJsonSchemaConverter,
  StandardJsonSchemaTarget,
  StandardSchemaV1,
  StandardSchemaV1Props,
} from "./src/validation/schema.ts";

// Server-Sent Events 流式推送
export { SseStream } from "./src/sse/stream.ts";
export type { SseEvent, SseOptions } from "./src/sse/types.ts";

// WebSocket 端点装饰器与连接上下文
export {
  Gateway,
  OnClose,
  OnMessage,
  OnOpen,
  OnPing,
  OnPong,
  OnUpgrade,
  WebSocket,
} from "./src/ws/decorators.ts";
export type { SocketContext } from "./src/ws/context.ts";

// 公共核心请求/中间件/升级类型
export type {
  HttpContext,
  HttpMethod,
  HttpMiddleware,
  HttpMiddlewareFn,
  HttpNext,
  MetadataKey,
  ReadonlyMetadataMap,
  RouteInfo,
  RouteResult,
  StateKey,
  UpgradeContext,
  UpgradeDecision,
  UpgradeResult,
} from "./src/types.ts";
