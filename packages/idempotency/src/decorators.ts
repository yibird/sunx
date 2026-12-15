import {
  createMetadataKey,
  SetMetadata,
  type HttpContext,
  type HttpMiddleware,
  type RouteInfo,
} from "@sunxjs/http";
import type {
  IdempotencyConflictStrategy,
  IdempotencyFailureMode,
  IdempotencyMode,
  IdempotencyOversizedStrategy,
} from "./contracts.ts";
import { IdempotencyConfigurationError } from "./errors.ts";

/** 自定义幂等键解析器：可从请求头、路径参数、查询串、鉴权上下文或克隆请求体中计算唯一键。 */
export type IdempotencyKeyResolver = (
  ctx: HttpContext,
) => string | null | undefined | Promise<string | null | undefined>;

/** 自定义请求指纹计算函数。 */
export type IdempotencyFingerprintResolver = (
  ctx: HttpContext,
) => string | undefined | Promise<string | undefined>;

/** `@Idempotent(...)` 装饰器与 HTTP 中间件共享的配置项。 */
export interface IdempotentOptions {
  /**
   * 自定义幂等键提取函数。若提供，则优先使用其返回值替代默认请求头提取；
   * 返回 `null` / `undefined` 时视作缺失（受 `required` 控制）。
   */
  readonly key?: IdempotencyKeyResolver;
  /** 当未提供 `key` 函数时读取的 HTTP 请求头名称，默认 `"idempotency-key"`。 */
  readonly header?: string;
  /** 可选业务/接口命名前缀（如 `"orders:create"`），用于命名空间隔离。 */
  readonly keyPrefix?: string;
  /**
   * 是否自动按 `${ctx.method}:${ctx.path}` 隔离幂等键，默认 `true`。
   * 若用户自定义 `key` 已全局唯一并希望跨路由共享，可设为 `false`。
   */
  readonly scopeByRoute?: boolean;
  /** 是否强制要求提供幂等键；默认 `true`（缺失返回 400）。设为 `false` 时缺失将直接放行。 */
  readonly required?: boolean;
  /** 完成后缓存结果的有效期（毫秒），默认继承服务配置（24 小时）。 */
  readonly ttlMs?: number;
  /** 处理中分布式锁租约（毫秒），默认继承服务配置（30 秒）。 */
  readonly lockTtlMs?: number;
  /** 自动续租间隔（毫秒）；`0` 关闭自动续租。 */
  readonly renewIntervalMs?: number;
  /** 幂等模式：`"replay"`（默认，缓存并重放响应）或 `"lock-only"`（仅防重）。 */
  readonly mode?: IdempotencyMode;
  /** 并发执行中冲突策略：`"reject"`（默认，返回 409）或 `"wait"`（等待完成后重放）。 */
  readonly onConflict?: IdempotencyConflictStrategy;
  /** `"wait"` 模式最大等待时长（毫秒）。 */
  readonly waitTimeoutMs?: number;
  /** `"wait"` 模式轮询间隔（毫秒）。 */
  readonly pollIntervalMs?: number;
  /** 存储故障降级策略：`"fail-closed"`（默认，返回 503）或 `"fail-open"`（放行）。 */
  readonly failureMode?: IdempotencyFailureMode;
  /**
   * 请求指纹一致性校验：
   * - `true`（默认）：自动对 method + path + query + cloned body 计算 SHA-256，不一致返回 422；
   * - `false`：关闭指纹校验；
   * - 函数：使用自定义指纹计算器。
   */
  readonly fingerprint?: boolean | IdempotencyFingerprintResolver;
  /** 判断哪些 HTTP 状态码应写入完成态缓存；默认仅缓存 `200 <= status < 300`。 */
  readonly shouldCacheStatus?: (status: number) => boolean;
  /** 幂等键最大长度，默认 `256`。 */
  readonly maxKeyLength?: number;
  /** 计算请求体指纹时最多读取的字节数，默认 `1 MiB`（`1_048_576`）。 */
  readonly maxBodyBytes?: number;
  /** 允许缓存的最大响应体字节数，默认 `1 MiB`（`1_048_576`）。 */
  readonly maxResponseBytes?: number;
  /** 响应体超过 `maxResponseBytes` 时的行为：`"skip"`（默认，记录告警并释放锁）或 `"error"`。 */
  readonly onResponseTooLarge?: IdempotencyOversizedStrategy;
  /** 不缓存的响应头名称列表（大小写不敏感，合并默认 hop-by-hop 与 `set-cookie` 黑名单）。 */
  readonly ignoredResponseHeaders?: readonly string[];
  /** 若提供，仅缓存该白名单内的响应头（大小写不敏感，仍会排除 `ignoredResponseHeaders`）。 */
  readonly allowedResponseHeaders?: readonly string[];
  /** 重放命中时是否附加重放标识响应头，默认 `true`。 */
  readonly exposeReplayedHeader?: boolean;
  /** 重放标识响应头名称，默认 `"Idempotency-Replayed"`。 */
  readonly replayedHeader?: string;
  /** 是否在响应中回写客户端幂等键响应头，默认 `false`。 */
  readonly exposeKeyHeader?: boolean;
  /** 返回 `409 Conflict` 时的 `Retry-After` 秒数，默认 `1`；设为 `0` 不附加该响应头。 */
  readonly retryAfterSeconds?: number;
}

/** 内部类级与方法级元数据键，使方法级 `@Idempotent` 可按字段覆盖类级 `@Idempotent`。 */
export const IDEMPOTENCY_HANDLERS = new WeakSet<HttpMiddleware>();
function requireMiddleware(route: RouteInfo, middleware: readonly HttpMiddleware[]): void {
  if (
    !route.metadata.get(IDEMPOTENCY_SKIP_KEY) &&
    !middleware.some((mw) => IDEMPOTENCY_HANDLERS.has(mw))
  ) {
    throw new IdempotencyConfigurationError(
      `${route.method} ${route.path} uses @Idempotent but is missing IdempotencyMiddleware.`,
    );
  }
}
const IDEMPOTENCY_CLASS_KEY = createMetadataKey<IdempotentOptions>(
  "sunx.idempotency.class",
  requireMiddleware,
);
const IDEMPOTENCY_METHOD_KEY = createMetadataKey<IdempotentOptions>(
  "sunx.idempotency.method",
  requireMiddleware,
);
const IDEMPOTENCY_SKIP_KEY = createMetadataKey<boolean>("sunx.idempotency.skip");

/** 公共元数据键引用（指向方法级配置；建议通过 `getIdempotencyMetadata(route)` 读取合并后的完整配置）。 */
export const IDEMPOTENCY_METADATA_KEY = IDEMPOTENCY_METHOD_KEY;

type DecoratorTargetContext = ClassDecoratorContext | ClassMethodDecoratorContext;

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验 `@Idempotent` 与 `IdempotencyMiddleware` 的 HTTP 选项，确保非法配置在定义/启动期即暴露。 */
export function validateIdempotentOptions(options: unknown): void {
  if (options === undefined) return;
  if (!isObjectLike(options)) {
    throw new IdempotencyConfigurationError("@Idempotent options must be an object.");
  }
  if (options.key !== undefined && typeof options.key !== "function") {
    throw new IdempotencyConfigurationError("@Idempotent key must be a function.");
  }
  if (
    options.header !== undefined &&
    (typeof options.header !== "string" || options.header.trim().length === 0)
  ) {
    throw new IdempotencyConfigurationError("@Idempotent header must be a non-empty string.");
  }
  if (
    options.keyPrefix !== undefined &&
    (typeof options.keyPrefix !== "string" || /\s/.test(options.keyPrefix))
  ) {
    throw new IdempotencyConfigurationError(
      "@Idempotent keyPrefix must be a string without whitespace.",
    );
  }
  if (options.scopeByRoute !== undefined && typeof options.scopeByRoute !== "boolean") {
    throw new IdempotencyConfigurationError("@Idempotent scopeByRoute must be a boolean.");
  }
  if (options.required !== undefined && typeof options.required !== "boolean") {
    throw new IdempotencyConfigurationError("@Idempotent required must be a boolean.");
  }
  for (const field of [
    "ttlMs",
    "lockTtlMs",
    "waitTimeoutMs",
    "pollIntervalMs",
    "maxKeyLength",
    "maxBodyBytes",
    "maxResponseBytes",
  ] as const) {
    const val = options[field];
    if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val) || val < 1)) {
      throw new IdempotencyConfigurationError(`@Idempotent ${field} must be a positive integer.`);
    }
  }
  for (const field of ["renewIntervalMs", "retryAfterSeconds"] as const) {
    const val = options[field];
    if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val) || val < 0)) {
      throw new IdempotencyConfigurationError(
        `@Idempotent ${field} must be a non-negative integer.`,
      );
    }
  }
  if (options.mode !== undefined && options.mode !== "replay" && options.mode !== "lock-only") {
    throw new IdempotencyConfigurationError('@Idempotent mode must be "replay" or "lock-only".');
  }
  if (
    options.onConflict !== undefined &&
    options.onConflict !== "reject" &&
    options.onConflict !== "wait"
  ) {
    throw new IdempotencyConfigurationError('@Idempotent onConflict must be "reject" or "wait".');
  }
  if (
    options.failureMode !== undefined &&
    options.failureMode !== "fail-closed" &&
    options.failureMode !== "fail-open"
  ) {
    throw new IdempotencyConfigurationError(
      '@Idempotent failureMode must be "fail-closed" or "fail-open".',
    );
  }
  if (
    options.fingerprint !== undefined &&
    typeof options.fingerprint !== "boolean" &&
    typeof options.fingerprint !== "function"
  ) {
    throw new IdempotencyConfigurationError(
      "@Idempotent fingerprint must be a boolean or function.",
    );
  }
  if (options.shouldCacheStatus !== undefined && typeof options.shouldCacheStatus !== "function") {
    throw new IdempotencyConfigurationError("@Idempotent shouldCacheStatus must be a function.");
  }
  if (
    options.onResponseTooLarge !== undefined &&
    options.onResponseTooLarge !== "skip" &&
    options.onResponseTooLarge !== "error"
  ) {
    throw new IdempotencyConfigurationError(
      '@Idempotent onResponseTooLarge must be "skip" or "error".',
    );
  }
  if (
    options.ignoredResponseHeaders !== undefined &&
    !Array.isArray(options.ignoredResponseHeaders)
  ) {
    throw new IdempotencyConfigurationError(
      "@Idempotent ignoredResponseHeaders must be an array of strings.",
    );
  }
  if (
    options.allowedResponseHeaders !== undefined &&
    !Array.isArray(options.allowedResponseHeaders)
  ) {
    throw new IdempotencyConfigurationError(
      "@Idempotent allowedResponseHeaders must be an array of strings.",
    );
  }
  if (
    options.exposeReplayedHeader !== undefined &&
    typeof options.exposeReplayedHeader !== "boolean"
  ) {
    throw new IdempotencyConfigurationError("@Idempotent exposeReplayedHeader must be a boolean.");
  }
  if (
    options.replayedHeader !== undefined &&
    (typeof options.replayedHeader !== "string" || options.replayedHeader.trim().length === 0)
  ) {
    throw new IdempotencyConfigurationError(
      "@Idempotent replayedHeader must be a non-empty string.",
    );
  }
  if (options.exposeKeyHeader !== undefined && typeof options.exposeKeyHeader !== "boolean") {
    throw new IdempotencyConfigurationError("@Idempotent exposeKeyHeader must be a boolean.");
  }
}

/**
 * 为 Controller 端点方法或整个 Controller 类声明幂等性保护。
 *
 * - 标注在方法上：仅保护该端点，支持自定义 `key` 函数、请求头、TTL、指纹校验与并发策略；
 * - 标注在 Controller 类上：保护类下所有端点，方法级 `@Idempotent(...)` 按字段覆盖类级选项，
 *   可配合 `@SkipIdempotency()` 对单个端点豁免。
 */
export function Idempotent(options: IdempotentOptions = {}) {
  validateIdempotentOptions(options);
  const frozen = Object.freeze({ ...options });
  return <T>(target: T, context: DecoratorTargetContext): T => {
    const key = context.kind === "class" ? IDEMPOTENCY_CLASS_KEY : IDEMPOTENCY_METHOD_KEY;
    return SetMetadata(key, frozen)(target, context);
  };
}

/** 在类级 `@Idempotent()` 生效时，豁免单个端点方法的幂等性检查。 */
export function SkipIdempotency() {
  return <T>(target: T, context: ClassMethodDecoratorContext): T =>
    SetMetadata(IDEMPOTENCY_SKIP_KEY, true)(target, context);
}

/**
 * 从 `@sunxjs/http` 的 `RouteInfo` 读取合并后的 `@Idempotent` 配置。
 * - 若端点未声明 `@Idempotent` 或标注了 `@SkipIdempotency()`，返回 `undefined`；
 * - 方法级选项按字段覆盖类级选项。
 */
export function getIdempotencyMetadata(route: RouteInfo): IdempotentOptions | undefined {
  if (route.metadata.get(IDEMPOTENCY_SKIP_KEY) === true) {
    return undefined;
  }
  const classOptions = route.metadata.get(IDEMPOTENCY_CLASS_KEY);
  const methodOptions = route.metadata.get(IDEMPOTENCY_METHOD_KEY);
  if (classOptions === undefined && methodOptions === undefined) {
    return undefined;
  }
  if (classOptions === undefined) return methodOptions;
  if (methodOptions === undefined) return classOptions;
  return Object.freeze({ ...classOptions, ...methodOptions });
}
