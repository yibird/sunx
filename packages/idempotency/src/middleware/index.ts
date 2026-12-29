import { Injectable } from "@sunxjs/core";
import {
  HttpError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type RouteInfo,
  type StateKey,
} from "@sunxjs/http";
import type { SerializedHttpResponse } from "../contracts.ts";
import {
  getIdempotencyMetadata,
  IDEMPOTENCY_HANDLERS,
  validateIdempotentOptions,
} from "../decorators.ts";
import {
  IdempotencyKeyMissingError,
  IdempotencyResponseTooLargeError,
  IdempotencyStoreError,
} from "../errors.ts";
import {
  attachResponseHeaders,
  buildStorageKey,
  computeRequestFingerprint,
  DEFAULT_IGNORED_RESPONSE_HEADERS,
  deserializeHttpResponse,
  normalizeIdempotencyKey,
  serializeHttpResponse,
} from "../fingerprint.ts";
import { IdempotencyService, type IdempotencyLockHandle } from "../service/index.ts";
import {
  IDEMPOTENCY_HTTP_OPTIONS,
  REQUEST_IDEMPOTENCY_STATE_KEY,
  type CachedRouteConfig,
  type HttpIdempotencyContext,
  type IdempotencyMiddlewareOptions,
} from "./context.ts";
import { mapIdempotencyErrorToHttp } from "./errors.ts";
import { isFunc, isString } from "@sunxjs/core/internal";

const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");
const AUTH_HTTP_SESSION_KEY = Symbol.for("sunx:auth:http:session") as StateKey<{
  readonly realm?: unknown;
  readonly subjectId?: unknown;
}>;
const DEFAULT_HEADER = "idempotency-key";
const DEFAULT_REPLAYED_HEADER = "Idempotency-Replayed";
const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
const DEFAULT_RETRY_AFTER_SECONDS = 1;

function defaultShouldCacheStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function isSseResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type");
  return contentType !== null && contentType.toLowerCase().startsWith("text/event-stream");
}

function buildHeaderSet(ignored: readonly string[] | undefined): ReadonlySet<string> {
  const set = new Set<string>(DEFAULT_IGNORED_RESPONSE_HEADERS);
  if (ignored !== undefined) {
    for (const h of ignored) set.add(h.toLowerCase());
  }
  return set;
}

function buildAllowedHeaderSet(
  allowed: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (allowed === undefined) return undefined;
  return new Set(allowed.map((h) => h.toLowerCase()));
}

/** 读取当前 HTTP 请求已解析的幂等上下文信息。 */
export function getIdempotencyContext(ctx: HttpContext): HttpIdempotencyContext | undefined {
  return isFunc(ctx.get)
    ? ctx.get(REQUEST_IDEMPOTENCY_STATE_KEY)
    : (ctx.state.get(REQUEST_IDEMPOTENCY_STATE_KEY) as HttpIdempotencyContext | undefined);
}

function setIdempotencyContext(ctx: HttpContext, value: HttpIdempotencyContext): void {
  if (isFunc(ctx.set)) {
    ctx.set(REQUEST_IDEMPOTENCY_STATE_KEY, value);
  } else {
    ctx.state.set(REQUEST_IDEMPOTENCY_STATE_KEY, value);
  }
}

function resolveAuthScope(ctx: HttpContext): string | undefined {
  const session = isFunc(ctx.get)
    ? ctx.get(AUTH_HTTP_SESSION_KEY)
    : (ctx.state.get(AUTH_HTTP_SESSION_KEY) as
        { readonly realm?: unknown; readonly subjectId?: unknown } | undefined);
  if (!session || typeof session !== "object") return undefined;
  const subjectId = session.subjectId;
  if (!isString(subjectId) || subjectId.length === 0) return undefined;
  const realm = isString(session.realm) && session.realm.length > 0 ? session.realm : "default";
  return `auth:${encodeURIComponent(realm)}/${encodeURIComponent(subjectId)}`;
}

/**
 * HTTP 幂等中间件：
 * - 以 `@Injectable` 类 Provider 形式由 `IdempotencyModule` 导出，可直接传入
 *   `HttpModule.forRoot({ middleware: [IdempotencyMiddleware] })` 而无需手动指定 module；
 * - 未标注 `@Idempotent`（或标注了 `@SkipIdempotency()`）的路由直接放行，零额外存储开销；
 * - 标注了 `@Idempotent` 的路由自动完成 Key 提取与校验、路由隔离、请求指纹比对、
 *   分布式锁互斥/等待、响应安全序列化重放与异常自动释放锁。
 */
@Injectable(IdempotencyService, IDEMPOTENCY_HTTP_OPTIONS)
export class IdempotencyMiddleware implements HttpMiddleware {
  readonly #service: IdempotencyService;
  readonly #defaults: IdempotencyMiddlewareOptions;
  readonly #routeCache = new WeakMap<RouteInfo, CachedRouteConfig | null>();

  constructor(service: IdempotencyService, defaults: IdempotencyMiddlewareOptions = {}) {
    validateIdempotentOptions(defaults);
    this.#service = service;
    this.#defaults = defaults;
    IDEMPOTENCY_HANDLERS.add(this);
    if (defaults.autoMount === false) {
      Object.defineProperty(this, AUTO_MIDDLEWARE, {
        value: { enabled: false, order: 150 },
        enumerable: false,
      });
    }
  }

  /** 编译期裁剪：仅挂载到声明了 `@Idempotent`（且未标注 `@SkipIdempotency()`）的路由，无关路由零开销。 */
  matchRoute(route: RouteInfo): boolean {
    return this.#resolveRouteConfig(route) !== null;
  }

  #resolveRouteConfig(route: RouteInfo): CachedRouteConfig | null {
    if (this.#routeCache.has(route)) {
      return this.#routeCache.get(route)!;
    }
    const routeMeta = getIdempotencyMetadata(route);
    if (routeMeta === undefined) {
      this.#routeCache.set(route, null);
      return null;
    }
    const opts: IdempotencyMiddlewareOptions = { ...this.#defaults, ...routeMeta };
    const cached: CachedRouteConfig = {
      opts,
      headerName: opts.header ?? DEFAULT_HEADER,
      required: opts.required ?? true,
      scopeByRoute: opts.scopeByRoute ?? true,
      scopeByAuth: opts.scopeByAuth ?? true,
      maxKeyLength: opts.maxKeyLength ?? this.#service.maxKeyLength,
      maxBodyBytes: opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      maxResponseBytes: opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      onResponseTooLarge: opts.onResponseTooLarge ?? "skip",
      shouldCacheStatus: opts.shouldCacheStatus ?? defaultShouldCacheStatus,
      exposeReplayedHeader: opts.exposeReplayedHeader ?? true,
      replayedHeader: opts.replayedHeader ?? DEFAULT_REPLAYED_HEADER,
      exposeKeyHeader: opts.exposeKeyHeader ?? false,
      retryAfterSeconds: opts.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS,
      mode: opts.mode ?? "replay",
      ignoredHeaders: buildHeaderSet(opts.ignoredResponseHeaders),
      allowedHeaders: buildAllowedHeaderSet(opts.allowedResponseHeaders),
    };
    this.#routeCache.set(route, cached);
    return cached;
  }

  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    const config = this.#resolveRouteConfig(ctx.route);
    if (config === null) {
      return next();
    }

    const {
      opts,
      headerName,
      required,
      scopeByRoute,
      scopeByAuth,
      maxKeyLength,
      maxBodyBytes,
      maxResponseBytes,
      onResponseTooLarge,
      shouldCacheStatus,
      exposeReplayedHeader,
      replayedHeader,
      exposeKeyHeader,
      retryAfterSeconds,
      mode,
      ignoredHeaders,
      allowedHeaders,
    } = config;

    // 1. 提取原始幂等键（自定义函数优先，否则读取请求头）
    let rawKeyInput: string | null | undefined;
    if (opts.key !== undefined) {
      rawKeyInput = await opts.key(ctx);
    } else {
      rawKeyInput = ctx.headers.get(headerName);
    }

    if (rawKeyInput === null || rawKeyInput === undefined || rawKeyInput.trim().length === 0) {
      if (!required) {
        return next();
      }
      const missingErr = new IdempotencyKeyMissingError(
        opts.key !== undefined
          ? "Idempotency key is required."
          : `Missing required idempotency key header "${headerName}".`,
        opts.key !== undefined ? undefined : { header: headerName },
      );
      mapIdempotencyErrorToHttp(missingErr, retryAfterSeconds);
    }

    let rawKey: string;
    try {
      rawKey = normalizeIdempotencyKey(rawKeyInput, maxKeyLength);
    } catch (error) {
      mapIdempotencyErrorToHttp(error, retryAfterSeconds);
    }

    // 2. 存储键作用域组合（含路由模板隔离，以及自定义 scope 或默认已认证主体隔离）
    let principalScope: string | undefined;
    if (opts.scope !== undefined) {
      const resolvedScope = await opts.scope(ctx);
      if (resolvedScope !== null && resolvedScope !== undefined) {
        const trimmedScope = resolvedScope.trim();
        if (trimmedScope.length > 0) principalScope = trimmedScope;
      }
    } else if (scopeByAuth) {
      principalScope = resolveAuthScope(ctx);
    }
    const storageKey = buildStorageKey({
      rawKey,
      ...(opts.keyPrefix === undefined ? {} : { keyPrefix: opts.keyPrefix }),
      ...(scopeByRoute ? { routeScope: `${ctx.method}:${ctx.path}` } : {}),
      ...(principalScope === undefined ? {} : { scope: principalScope }),
    });

    // 3. 计算请求指纹（默认开启，保护同一 Key 不同 Payload 的误用）
    let fingerprint: string | undefined;
    const fingerprintOpt = opts.fingerprint ?? true;
    if (fingerprintOpt === true) {
      fingerprint = await computeRequestFingerprint(ctx, maxBodyBytes);
    } else if (isFunc(fingerprintOpt)) {
      fingerprint = await fingerprintOpt(ctx);
    }

    // 4. 尝试原子进入幂等执行（仅在最终生效策略为 "wait" 时读取 ctx.signal，避免无谓分配 AbortController）
    const effectiveOnConflict = opts.onConflict ?? this.#service.onConflict;
    let began;
    try {
      began = await this.#service.begin<SerializedHttpResponse>({
        key: storageKey,
        ...(fingerprint === undefined ? {} : { fingerprint }),
        ...(opts.ttl === undefined ? {} : { ttl: opts.ttl }),
        ...(opts.lockTtl === undefined ? {} : { lockTtl: opts.lockTtl }),
        ...(opts.renewInterval === undefined ? {} : { renewInterval: opts.renewInterval }),
        mode,
        ...(opts.onConflict === undefined ? {} : { onConflict: opts.onConflict }),
        ...(opts.waitTimeout === undefined ? {} : { waitTimeout: opts.waitTimeout }),
        ...(opts.pollInterval === undefined ? {} : { pollInterval: opts.pollInterval }),
        ...(opts.failureMode === undefined ? {} : { failureMode: opts.failureMode }),
        ...(effectiveOnConflict === "wait" ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      mapIdempotencyErrorToHttp(error, retryAfterSeconds);
    }

    // 5. 命中已完成缓存：还原并重放原始 HTTP 响应
    if (began.status === "replayed") {
      setIdempotencyContext(
        ctx,
        Object.freeze({
          rawKey,
          storageKey,
          ...(fingerprint === undefined ? {} : { fingerprint }),
          replayed: true,
        } satisfies HttpIdempotencyContext),
      );

      const cached = began.record.value;
      if (cached === undefined) {
        throw new HttpError(409, `Idempotency key "${rawKey}" has already been completed.`);
      }
      const extraHeaders: Array<readonly [string, string]> = [];
      if (exposeReplayedHeader) {
        extraHeaders.push([replayedHeader, "true"]);
      }
      if (exposeKeyHeader) {
        extraHeaders.push([headerName, rawKey]);
      }
      return deserializeHttpResponse(cached, extraHeaders);
    }

    // 6. fail-open 降级直通
    if (began.status === "bypassed") {
      setIdempotencyContext(
        ctx,
        Object.freeze({
          rawKey,
          storageKey,
          ...(fingerprint === undefined ? {} : { fingerprint }),
          replayed: false,
        } satisfies HttpIdempotencyContext),
      );
      return next();
    }

    // 7. 首次获取锁：执行下游控制器与校验链
    const { lock } = began;
    setIdempotencyContext(
      ctx,
      Object.freeze({
        rawKey,
        storageKey,
        ...(fingerprint === undefined ? {} : { fingerprint }),
        replayed: false,
      } satisfies HttpIdempotencyContext),
    );

    let response: Response;
    try {
      response = await next();
    } catch (error) {
      await lock.release("handler-error");
      throw error;
    }

    try {
      // 不可缓存的状态码（默认非 2xx）或 SSE 流式响应：释放锁以便客户端安全重试
      if (!shouldCacheStatus(response.status)) {
        await lock.release(`status-${response.status}`);
        return response;
      }

      if (mode === "lock-only") {
        await this.#completeOrReject(lock, undefined, opts.ttl, storageKey, retryAfterSeconds);
        return exposeKeyHeader ? attachResponseHeaders(response, [[headerName, rawKey]]) : response;
      }

      if (isSseResponse(response)) {
        this.#warn("Skipping idempotency response caching for SSE stream", {
          event: "idempotency.http.streamSkipped",
          key: storageKey,
          path: ctx.path,
        });
        await lock.release("sse-stream");
        return response;
      }

      const serializedResult = await serializeHttpResponse(response, {
        maxResponseBytes,
        ignoredHeaders,
        allowedHeaders,
        preferRawBytes: this.#service.storeName === "memory",
      });

      if (serializedResult.tooLarge) {
        await lock.release("response-too-large");
        if (onResponseTooLarge === "error") {
          mapIdempotencyErrorToHttp(
            new IdempotencyResponseTooLargeError(serializedResult.size, maxResponseBytes),
            retryAfterSeconds,
          );
        }
        this.#warn(
          "Skipping idempotency response caching because response exceeds maxResponseBytes",
          {
            event: "idempotency.http.responseTooLarge",
            key: storageKey,
            path: ctx.path,
            size: serializedResult.size,
            maxResponseBytes,
          },
        );
        return response;
      }

      await this.#completeOrReject(
        lock,
        serializedResult.serialized,
        opts.ttl,
        storageKey,
        retryAfterSeconds,
      );
      return exposeKeyHeader ? attachResponseHeaders(response, [[headerName, rawKey]]) : response;
    } catch (error) {
      // 序列化/提交阶段抛错必须立即释放锁，否则该 Key 会被持有到 lockTtl（默认 30s），
      // 期间所有重试都只能拿到 409。
      // 注意：若错误来自 complete()，句柄已结算（settled），release() 为空操作，
      // 锁会保留至 TTL —— 这是刻意的 fail-closed，避免客户端重试导致重复执行。
      await lock.release("middleware-error");
      throw error;
    } finally {
      lock.stopHeartbeat();
    }
  }

  /**
   * 提交完成态；失败必须显式拒绝（503），绝不返回「假成功」：
   * 处理器已经执行，若记录未持久化却仍返回 200，客户端重试会重复执行。
   */
  async #completeOrReject(
    lock: IdempotencyLockHandle<SerializedHttpResponse>,
    value: SerializedHttpResponse | undefined,
    ttl: number | undefined,
    storageKey: string,
    retryAfterSeconds: number,
  ): Promise<void> {
    let persisted: boolean;
    try {
      persisted = await lock.complete(value, ttl);
    } catch (error) {
      // 存储异常（IdempotencyStoreError）统一映射为 503，绝不降级放行。
      mapIdempotencyErrorToHttp(error, retryAfterSeconds);
    }
    if (persisted) return;
    this.#warn("Idempotency record was not persisted; rejecting instead of returning a false 200", {
      event: "idempotency.http.completeNotPersisted",
      key: storageKey,
    });
    mapIdempotencyErrorToHttp(
      new IdempotencyStoreError(
        this.#service.storeName,
        "complete",
        `Idempotency record for key "${storageKey}" was not persisted (lock ownership lost or service closed).`,
      ),
      retryAfterSeconds,
    );
  }

  #warn(message: string, context: Record<string, unknown>): void {
    try {
      this.#defaults.logger?.warn(message, context);
    } catch {
      // 日志异常隔离
    }
  }
}

Object.defineProperty(IdempotencyMiddleware, AUTO_MIDDLEWARE, {
  value: { enabled: true, order: 150 },
  enumerable: false,
});

/** 创建独立 `IdempotencyMiddleware` 实例的便捷工厂函数（无需 DI 模块也可直接使用）。 */
export function createIdempotencyMiddleware(
  service: IdempotencyService,
  options: IdempotencyMiddlewareOptions = {},
): IdempotencyMiddleware {
  return new IdempotencyMiddleware(service, options);
}
