import { createToken, type Logger } from "@sunxjs/core";
import { createStateKey } from "@sunxjs/http";
import type { IdempotencyMode } from "../contracts.ts";
import type { IdempotentOptions } from "../decorators.ts";

/** `IdempotencyMiddleware` 绑定的全局默认 HTTP 选项 DI Token（由 `IdempotencyModule` 自动注册）。 */
export const IDEMPOTENCY_HTTP_OPTIONS = createToken<IdempotencyMiddlewareOptions>(
  "sunx:idempotency:http:options",
);

export const REQUEST_IDEMPOTENCY_STATE_KEY = createStateKey<HttpIdempotencyContext>(
  "sunx.idempotency.http.context",
);

export interface CachedRouteConfig {
  readonly opts: IdempotencyMiddlewareOptions;
  readonly headerName: string;
  readonly required: boolean;
  readonly scopeByRoute: boolean;
  readonly scopeByAuth: boolean;
  readonly maxKeyLength: number;
  readonly maxBodyBytes: number;
  readonly maxResponseBytes: number;
  readonly onResponseTooLarge: "skip" | "error";
  readonly shouldCacheStatus: (status: number) => boolean;
  readonly exposeReplayedHeader: boolean;
  readonly replayedHeader: string;
  readonly exposeKeyHeader: boolean;
  readonly retryAfterSeconds: number;
  readonly mode: IdempotencyMode;
  readonly ignoredHeaders: ReadonlySet<string>;
  readonly allowedHeaders: ReadonlySet<string> | undefined;
}

/** 绑定到当前 HTTP 请求的幂等上下文信息，供下游业务处理器或日志中间件读取。 */
export interface HttpIdempotencyContext {
  /** 客户端提供或自定义解析出的原始幂等键。 */
  readonly rawKey: string;
  /** 组合了前缀与路由范围后的完整存储键。 */
  readonly storageKey: string;
  /** 计算出的请求指纹（关闭指纹校验时为 `undefined`）。 */
  readonly fingerprint?: string;
  /** 本次请求是否命中重放缓存（进入处理器时恒为 `false`）。 */
  readonly replayed: boolean;
}

/** `IdempotencyMiddleware` 全局默认选项（可被类级与方法级 `@Idempotent(...)` 覆盖）。 */
export interface IdempotencyMiddlewareOptions extends IdempotentOptions {
  /**
   * 是否允许 `@sunxjs/http` 自动挂载 `IdempotencyMiddleware`（默认 `true`，排序权重 `150`，
   * 位于 `HttpAuthMiddleware` `100` 之后、协议中间件 `200` 之前）。
   */
  readonly autoMount?: boolean;
  /** 可选日志器（记录跳过超大响应或流式响应等告警）。 */
  readonly logger?: Logger;
}
