import type { LogContext } from "@sunxjs/core";
import type { HttpContext } from "@sunxjs/http";
import type { ActiveLogLevel } from "../levels.ts";
import type { TraceContext } from "../types.ts";

/** 绑定到单个 HTTP 请求的完整链路追踪信息。 */
export interface HttpRequestTrace extends TraceContext {
  readonly requestId: string;
  /** 可直接透传给下游服务或回写响应头的标准 W3C `traceparent` 字符串。 */
  readonly traceparent: string;
}

/** `httpLogging()` 中间件配置选项。 */
export interface HttpLoggingOptions {
  /**
   * 跳过指定请求的日志与追踪处理（例如 `/health`、`/ready`、`/metrics`）。
   * 回调异常会被安全隔离（按不忽略处理）。
   */
  readonly ignore?: (ctx: HttpContext) => boolean;
  /** 读取入站 W3C Trace Context 的请求头名，默认 `"traceparent"`。 */
  readonly traceHeader?: string;
  /** 读取/回写请求 ID 的头名，默认 `"x-request-id"`。 */
  readonly requestIdHeader?: string;
  /** 是否信任并复用合法入站 `x-request-id` 头，默认 `true`。 */
  readonly trustRequestId?: boolean;
  /** 生成新请求 ID 的工厂；默认使用 Bun 原生有序 `Bun.randomUUIDv7()`。 */
  readonly generateRequestId?: (ctx: HttpContext) => string;
  /** 是否在响应头回写 `x-request-id`，默认 `true`。 */
  readonly exposeRequestIdHeader?: boolean;
  /** 是否在响应头回写标准 `traceparent`，默认 `false`。 */
  readonly exposeTraceparentHeader?: boolean;
  /**
   * 自定义外部追踪解析器（例如显式桥接 OpenTelemetry `trace.getActiveSpan()`）。
   * 若省略且传入的是 `StructuredLogger`，中间件也会自动调用 `logger.readProviderContext()` 复用外层活跃 Span。
   */
  readonly resolveTrace?: (ctx: HttpContext) => Partial<TraceContext> | undefined;
  /** 是否在请求进入时输出一条 `debug` 级别的 `http.request.started` 日志，默认 `false`。 */
  readonly logStart?: boolean;
  /** 按 HTTP 状态码映射访问日志级别；默认 `>= 500` 为 `error`，`>= 400` 为 `warn`，其余为 `info`。 */
  readonly levelForStatus?: (status: number) => ActiveLogLevel;
  /** 是否在访问日志中记录 `userAgent`，默认 `false`。 */
  readonly includeUserAgent?: boolean;
  /** 是否在访问日志中记录 URL 查询串 `query`，默认 `false`（避免无意暴露查询参数令牌）。 */
  readonly includeQuery?: boolean;
  /** 追加自定义访问上下文字段（异常自动隔离）。 */
  readonly extraContext?: (ctx: HttpContext, response?: Response) => LogContext | undefined;
  /** 访问日志使用的 `package` 字段名，默认 `"http"`。 */
  readonly packageName?: string;
}
