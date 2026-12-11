import { randomBytes, timingSafeEqual } from "node:crypto";
import { RequestContext } from "../context/context.ts";
import type { CookieOptions } from "../cookies.ts";
import {
  ForbiddenError,
  HttpDefinitionError,
  HttpError,
  TooManyRequestsError,
} from "../error/errors.ts";
import { assertOptionKeys } from "../module/options.ts";
import { normalizePrefix } from "../route/metadata.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";

/** 内部元数据符号：标记内置 `healthCheck()` 的 liveness 路径，供 `HttpServer` 在排空期自动豁免。 */
export const HEALTH_LIVENESS_PATH = Symbol("sunx.http.healthLivenessPath");

/** 内部接口：携带 liveness 路径元数据的健康检查中间件。 */
export interface HealthCheckMiddleware extends HttpMiddleware {
  readonly [HEALTH_LIVENESS_PATH]?: string;
}

const probePaths = new WeakMap<HttpMiddleware["handle"], readonly string[]>();

/** 只裁剪确定不可能命中探针的路由；未匹配请求始终经过完整全局管线。 */
export function appliesToRoute(middleware: HttpMiddleware, method: string, path: string): boolean {
  const probes = probePaths.get(middleware.handle);
  if (!probes) return true;
  if (method !== "GET" && method !== "HEAD") return false;
  const dynamic = path.search(/[:*]/);
  if (dynamic === -1) return probes.includes(path);
  // 第一个动态段前的固定前缀不同，不可能命中同一个探针。
  const prefix = path.slice(0, dynamic);
  return probes.some((probe) => probe.startsWith(prefix));
}

/** 从完整或相对 URL 中无分配提取 pathname（不包含 query 与 hash）。 */
export function extractPathname(url: string): string {
  let start = 0;
  const schemeEnd = url.indexOf("://");
  if (schemeEnd !== -1) {
    start = url.indexOf("/", schemeEnd + 3);
    if (start === -1) return "/";
  }
  let end = url.length;
  const queryIndex = url.indexOf("?", start);
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  const hashIndex = url.indexOf("#", start);
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  return start === end ? "/" : url.slice(start, end);
}

/** 优先原地修改响应头，遇到不可变 `Headers`（如 `Response.redirect`）时无损克隆。 */
function mutateResponseHeaders(response: Response, apply: (headers: Headers) => void): Response {
  try {
    apply(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    apply(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/** 去重合并 `Vary` 响应头字段，避免覆盖上游已有 `Vary` 值。 */
function appendVary(headers: Headers, field: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", field);
    return;
  }
  const lowerField = field.toLowerCase();
  const parts = existing.split(",").map((part) => part.trim());
  for (const part of parts) {
    if (part === "*" || part.toLowerCase() === lowerField) return;
  }
  headers.set("vary", `${existing}, ${field}`);
}

function joinHeaderList(value: readonly string[] | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : value.join(", ");
}

function matchOriginPattern(origin: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const pattern of patterns) {
    if (typeof pattern === "string") {
      if (origin === pattern) return true;
    } else if (pattern instanceof RegExp) {
      pattern.lastIndex = 0;
      if (pattern.test(origin)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 1. CORS 中间件
// ---------------------------------------------------------------------------

/** `cors()` 允许的来源匹配规则。 */
export type CorsOriginOption =
  | boolean
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | ((
      origin: string,
      ctx: HttpContext,
    ) => boolean | string | null | undefined | Promise<boolean | string | null | undefined>);

/** `cors()` 中间件配置选项。 */
export interface CorsOptions {
  /** 允许的来源；默认 `"*"`（开启 `credentials: true` 时自动回显请求 `Origin` 并附加 `Vary: Origin`）。 */
  readonly origin?: CorsOriginOption;
  /** 预检响应允许的 HTTP 方法；默认 `["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"]`。 */
  readonly methods?: readonly string[] | string;
  /** 预检响应允许的请求头；省略时自动回显 `Access-Control-Request-Headers`。 */
  readonly allowedHeaders?: readonly string[] | string;
  /** 允许浏览器脚本读取的响应头列表。 */
  readonly exposedHeaders?: readonly string[] | string;
  /** 是否允许携带凭证（Cookie / Authorization）；默认 `false`。 */
  readonly credentials?: boolean;
  /** 是否响应 WICG Private Network Access 预检（`Access-Control-Allow-Private-Network: true`）；默认 `false`。 */
  readonly allowPrivateNetwork?: boolean;
  /** 预检结果缓存时长（秒，非负整数）。 */
  readonly maxAge?: number;
  /** 预检响应状态码；默认 `204`。 */
  readonly optionsSuccessStatus?: number;
  /** 为 `true` 时预检请求继续交由下游路由处理；默认 `false`。 */
  readonly preflightContinue?: boolean;
}

const DEFAULT_CORS_METHODS = "GET, HEAD, PUT, PATCH, POST, DELETE";

interface ResolvedOrigin {
  readonly value: string | undefined;
  readonly varyOrigin: boolean;
}

async function resolveCorsOrigin(
  option: CorsOriginOption,
  requestOrigin: string | null,
  credentials: boolean,
  ctx: HttpContext,
): Promise<ResolvedOrigin> {
  if (option === false) return { value: undefined, varyOrigin: false };
  if (option === "*") {
    if (credentials) {
      return { value: requestOrigin ?? undefined, varyOrigin: true };
    }
    return { value: "*", varyOrigin: false };
  }
  if (option === true) {
    return { value: requestOrigin ?? undefined, varyOrigin: true };
  }
  if (typeof option === "string") {
    return {
      value: requestOrigin === option ? option : undefined,
      varyOrigin: true,
    };
  }
  if (Array.isArray(option)) {
    const matched = requestOrigin !== null && matchOriginPattern(requestOrigin, option);
    return { value: matched ? requestOrigin : undefined, varyOrigin: true };
  }
  if (option instanceof RegExp) {
    option.lastIndex = 0;
    const matched = requestOrigin !== null && option.test(requestOrigin);
    return { value: matched ? requestOrigin : undefined, varyOrigin: true };
  }
  if (typeof option === "function") {
    if (requestOrigin === null) return { value: undefined, varyOrigin: true };
    const result = await option(requestOrigin, ctx);
    if (result === true) return { value: requestOrigin, varyOrigin: true };
    if (typeof result === "string" && result.length > 0) return { value: result, varyOrigin: true };
    return { value: undefined, varyOrigin: true };
  }
  return { value: undefined, varyOrigin: false };
}

/**
 * 零依赖 CORS 中间件：支持动态/白名单/正则/回调 origin、credentials、exposedHeaders 与 `OPTIONS` 预检短路。
 */
export function cors(options: CorsOptions = {}): HttpMiddleware {
  assertOptionKeys("cors", options, [
    "origin",
    "methods",
    "allowedHeaders",
    "exposedHeaders",
    "credentials",
    "allowPrivateNetwork",
    "maxAge",
    "optionsSuccessStatus",
    "preflightContinue",
  ]);
  const originOption: CorsOriginOption = options.origin ?? "*";
  const credentials = options.credentials === true;
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  const methodsHeader = joinHeaderList(options.methods) ?? DEFAULT_CORS_METHODS;
  const allowedHeadersConfig = joinHeaderList(options.allowedHeaders);
  const exposedHeadersConfig = joinHeaderList(options.exposedHeaders);
  const maxAge = options.maxAge;
  if (maxAge !== undefined && (!Number.isInteger(maxAge) || maxAge < 0)) {
    throw new HttpDefinitionError("cors maxAge must be a non-negative integer.");
  }
  const optionsSuccessStatus = options.optionsSuccessStatus ?? 204;
  if (
    !Number.isInteger(optionsSuccessStatus) ||
    optionsSuccessStatus < 200 ||
    optionsSuccessStatus > 299
  ) {
    throw new HttpDefinitionError("cors optionsSuccessStatus must be a 2xx integer status code.");
  }
  const preflightContinue = options.preflightContinue === true;

  const applyCommonHeaders = (headers: Headers, resolved: ResolvedOrigin): void => {
    if (resolved.varyOrigin) appendVary(headers, "Origin");
    if (resolved.value !== undefined) {
      headers.set("access-control-allow-origin", resolved.value);
      if (credentials) headers.set("access-control-allow-credentials", "true");
    }
  };

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      const requestOrigin = ctx.headers.get("origin");
      const resolved = await resolveCorsOrigin(originOption, requestOrigin, credentials, ctx);

      const isPreflight =
        ctx.method === "OPTIONS" &&
        (ctx.headers.has("access-control-request-method") || requestOrigin !== null);

      if (isPreflight) {
        const applyPreflight = (headers: Headers): void => {
          applyCommonHeaders(headers, resolved);
          appendVary(headers, "Access-Control-Request-Method");
          if (resolved.value !== undefined) {
            headers.set("access-control-allow-methods", methodsHeader);
            if (allowedHeadersConfig !== undefined) {
              headers.set("access-control-allow-headers", allowedHeadersConfig);
            } else {
              const requested = ctx.headers.get("access-control-request-headers");
              if (requested) {
                headers.set("access-control-allow-headers", requested);
                appendVary(headers, "Access-Control-Request-Headers");
              }
            }
            if (
              allowPrivateNetwork &&
              ctx.headers.get("access-control-request-private-network") === "true"
            ) {
              headers.set("access-control-allow-private-network", "true");
            }
            if (maxAge !== undefined) {
              headers.set("access-control-max-age", String(maxAge));
            }
          }
        };

        if (!preflightContinue) {
          const headers = new Headers();
          applyPreflight(headers);
          return new Response(null, { status: optionsSuccessStatus, headers });
        }
        const response = await next();
        return mutateResponseHeaders(response, applyPreflight);
      }

      const response = await next();
      if (!resolved.varyOrigin && resolved.value === undefined) return response;
      return mutateResponseHeaders(response, (headers) => {
        applyCommonHeaders(headers, resolved);
        if (
          resolved.value !== undefined &&
          exposedHeadersConfig !== undefined &&
          exposedHeadersConfig.length > 0
        ) {
          headers.set("access-control-expose-headers", exposedHeadersConfig);
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 2. 安全响应头中间件
// ---------------------------------------------------------------------------

/** `securityHeaders()` 的 HSTS 精细配置项。 */
export interface HstsOptions {
  /** `max-age` 秒数；默认 `31536000`（1 年）。 */
  readonly maxAge?: number;
  /** 是否附加 `includeSubDomains`；默认 `true`。 */
  readonly includeSubDomains?: boolean;
  /** 是否附加 `preload`；默认 `false`。 */
  readonly preload?: boolean;
}

/** `securityHeaders()` 中间件配置选项；任意项传 `false` 可禁用对应默认头。 */
export interface SecurityHeadersOptions {
  /** `X-Content-Type-Options`，默认 `"nosniff"`。 */
  readonly contentTypeOptions?: string | false;
  /** `X-Frame-Options`，默认 `"DENY"`。 */
  readonly frameOptions?: "DENY" | "SAMEORIGIN" | (string & {}) | false;
  /** `Referrer-Policy`，默认 `"no-referrer"`。 */
  readonly referrerPolicy?: string | false;
  /** `Cross-Origin-Opener-Policy`，默认 `"same-origin"`。 */
  readonly crossOriginOpenerPolicy?: string | false;
  /** `Cross-Origin-Resource-Policy`，默认不设置。 */
  readonly crossOriginResourcePolicy?: string | false;
  /** `Strict-Transport-Security`，默认不设置；`true` 使用 `max-age=31536000; includeSubDomains`。 */
  readonly hsts?: boolean | string | HstsOptions;
  /** `Content-Security-Policy`，默认不设置。 */
  readonly csp?: string | false;
  /** `Permissions-Policy`，默认不设置。 */
  readonly permissionsPolicy?: string | false;
}

function formatHsts(hsts: SecurityHeadersOptions["hsts"]): string | undefined {
  if (hsts === undefined || hsts === false) return undefined;
  if (hsts === true) return "max-age=31536000; includeSubDomains";
  if (typeof hsts === "string") return hsts;
  const maxAge = hsts.maxAge ?? 31_536_000;
  if (!Number.isInteger(maxAge) || maxAge < 0) {
    throw new HttpDefinitionError("securityHeaders hsts.maxAge must be a non-negative integer.");
  }
  let value = `max-age=${maxAge}`;
  if (hsts.includeSubDomains !== false) value += "; includeSubDomains";
  if (hsts.preload === true) value += "; preload";
  return value;
}

/**
 * 生产级安全响应头中间件：预计算静态头表，仅在响应尚未设置同名头时补充默认安全策略。
 */
export function securityHeaders(options: SecurityHeadersOptions = {}): HttpMiddleware {
  assertOptionKeys("securityHeaders", options, [
    "contentTypeOptions",
    "frameOptions",
    "referrerPolicy",
    "crossOriginOpenerPolicy",
    "crossOriginResourcePolicy",
    "hsts",
    "csp",
    "permissionsPolicy",
  ]);
  const entries: Array<readonly [string, string]> = [];
  const push = (name: string, value: string | false | undefined): void => {
    if (typeof value === "string" && value.length > 0) entries.push([name, value]);
  };

  push(
    "x-content-type-options",
    options.contentTypeOptions === undefined ? "nosniff" : options.contentTypeOptions,
  );
  push("x-frame-options", options.frameOptions === undefined ? "DENY" : options.frameOptions);
  push(
    "referrer-policy",
    options.referrerPolicy === undefined ? "no-referrer" : options.referrerPolicy,
  );
  push(
    "cross-origin-opener-policy",
    options.crossOriginOpenerPolicy === undefined ? "same-origin" : options.crossOriginOpenerPolicy,
  );
  push("cross-origin-resource-policy", options.crossOriginResourcePolicy);
  push("strict-transport-security", formatHsts(options.hsts));
  push("content-security-policy", options.csp);
  push("permissions-policy", options.permissionsPolicy);

  return {
    async handle(_ctx: HttpContext, next: HttpNext): Promise<Response> {
      const response = await next();
      if (entries.length === 0) return response;
      return mutateResponseHeaders(response, (headers) => {
        for (const [name, value] of entries) {
          if (!headers.has(name)) headers.set(name, value);
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 3. 限流中间件
// ---------------------------------------------------------------------------

/** 单次限流扣减结果。 */
export interface RateLimitConsumeResult {
  /** 当前窗口内已累计请求次数（包含本次）。 */
  readonly count: number;
  /** 当前窗口重置时间戳（Unix 毫秒）。 */
  readonly resetAt: number;
}

/** 可插拔限流存储协议；可对接 `@sunx/cache`、Redis 等外部共享存储。 */
export interface RateLimitStore {
  consume(key: string, windowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
  dispose?(): void | Promise<void>;
}

/** `rateLimit()` 中间件配置选项。 */
export interface RateLimitOptions {
  /** 单个窗口内允许的最大请求数（正整数）。 */
  readonly limit: number;
  /** 窗口时长（毫秒，正数）；默认 `60_000`。 */
  readonly windowMs?: number;
  /** 限流维度键提取函数；默认使用 `ctx.ip ?? "global"`。 */
  readonly keyGenerator?: (ctx: HttpContext) => string | Promise<string>;
  /** 返回 `true` 时跳过本次限流检查。 */
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
  /** 自定义存储后端；省略时使用有界内存固定窗口存储。 */
  readonly store?: RateLimitStore;
  /** 内存存储最多保留的有效窗口数，默认 `10_000`；满容量时新键返回 429，直到有窗口到期。 */
  readonly maxEntries?: number;
  /** 是否回写 `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` 响应头；默认 `true`。 */
  readonly headers?: boolean;
  /** 触发限流时 `TooManyRequestsError` 的提示消息；默认 `"Too Many Requests"`。 */
  readonly message?: string;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

/** 固定窗口按到期顺序释放；没有空槽时拒绝新键，保留现有配额。 */
class MemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, MemoryBucket>();
  readonly #maxEntries: number;
  readonly #sweepIntervalMs: number;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(maxEntries: number, windowMs: number) {
    this.#maxEntries = maxEntries;
    this.#sweepIntervalMs = Math.min(Math.max(windowMs, 1_000), 60_000);
  }

  consume(key: string, windowMs: number): RateLimitConsumeResult {
    const now = Date.now();
    const existing = this.#buckets.get(key);
    if (existing && existing.resetAt > now) {
      existing.count++;
      return { count: existing.count, resetAt: existing.resetAt };
    }
    if (existing) this.#buckets.delete(key);

    if (this.#buckets.size >= this.#maxEntries) {
      // 固定窗口长度相同，最早插入的桶最先过期；不能为了接纳新键而重置有效配额。
      const [oldestKey, oldest] = this.#buckets.entries().next().value!;
      if (oldest.resetAt > now) return { count: Infinity, resetAt: oldest.resetAt };
      this.#buckets.delete(oldestKey);
    }

    const bucket: MemoryBucket = { count: 1, resetAt: now + windowMs };
    this.#buckets.set(key, bucket);
    this.#ensureTimer();
    return { count: 1, resetAt: bucket.resetAt };
  }

  #sweep(now: number): void {
    for (const [key, bucket] of this.#buckets) {
      if (bucket.resetAt <= now) this.#buckets.delete(key);
    }
    if (this.#buckets.size === 0) this.#stopTimer();
  }

  #ensureTimer(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      this.#sweep(Date.now());
    }, this.#sweepIntervalMs);
    this.#timer.unref?.();
  }

  #stopTimer(): void {
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

/**
 * 生产级限流中间件：支持自定义存储（如 `@sunx/cache` / Redis）与内置有界内存存储，
 * 自动输出标准 `RateLimit-*` / `Retry-After` 头并在超限时抛出 `TooManyRequestsError` (429)。
 */
export function rateLimit(options: RateLimitOptions): HttpMiddleware {
  assertOptionKeys("rateLimit", options, [
    "limit",
    "windowMs",
    "keyGenerator",
    "skip",
    "store",
    "maxEntries",
    "headers",
    "message",
  ]);
  const { limit } = options;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new HttpDefinitionError("rateLimit limit must be a positive integer.");
  }
  const windowMs = options.windowMs ?? 60_000;
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new HttpDefinitionError("rateLimit windowMs must be a positive finite number.");
  }
  const maxEntries = options.maxEntries ?? 10_000;
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new HttpDefinitionError("rateLimit maxEntries must be a positive integer.");
  }
  const includeHeaders = options.headers !== false;
  const message = options.message ?? "Too Many Requests";
  const keyGenerator = options.keyGenerator ?? ((ctx: HttpContext) => ctx.ip ?? "global");
  const skip = options.skip;
  const store = options.store ?? new MemoryRateLimitStore(maxEntries, windowMs);
  const limitHeader = String(limit);

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (skip && (await skip(ctx))) return next();

      const key = await keyGenerator(ctx);
      const { count, resetAt } = await store.consume(key, windowMs);
      const remaining = Math.max(0, limit - count);
      const resetSeconds = Math.max(0, Math.ceil((resetAt - Date.now()) / 1_000));

      if (count > limit) {
        const retryAfter = String(Math.max(1, resetSeconds));
        const headers: Record<string, string> = includeHeaders
          ? {
              "ratelimit-limit": limitHeader,
              "ratelimit-remaining": "0",
              "ratelimit-reset": String(resetSeconds),
              "retry-after": retryAfter,
            }
          : { "retry-after": retryAfter };
        throw new TooManyRequestsError(message, { headers });
      }

      const response = await next();
      if (!includeHeaders) return response;
      const remainingHeader = String(remaining);
      const resetHeader = String(resetSeconds);
      return mutateResponseHeaders(response, (headers) => {
        headers.set("ratelimit-limit", limitHeader);
        headers.set("ratelimit-remaining", remainingHeader);
        headers.set("ratelimit-reset", resetHeader);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 4. 健康检查中间件（K8s Liveness / Readiness 探针）
// ---------------------------------------------------------------------------

/** 单项就绪检查函数：返回 `false` 或抛出异常均视为不健康。 */
export type HealthCheckFn = () => void | boolean | Promise<void | boolean>;

/** `healthCheck()` 中间件配置选项。 */
export interface HealthCheckOptions {
  /** 存活探针路径；默认 `"/livez"`（自动在排空期豁免），传 `false` 禁用。 */
  readonly livenessPath?: string | false;
  /** 就绪探针路径；默认 `"/readyz"`，传 `false` 禁用。 */
  readonly readinessPath?: string | false;
  /** 就绪探针并行执行的依赖检查集合。 */
  readonly checks?: Readonly<Record<string, HealthCheckFn>>;
  /** 单项检查超时上限（毫秒，正数）；默认 `5_000`。 */
  readonly timeoutMs?: number;
}

interface CheckResult {
  readonly status: "ok" | "error";
  readonly message?: string;
}

const HEALTH_JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
});

async function runHealthCheck(fn: HealthCheckFn, timeoutMs: number): Promise<CheckResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Health check timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    if (result === false) return { status: "error", message: "Health check returned false" };
    return { status: "ok" };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * K8s 友好健康检查中间件：
 * - `livenessPath`（默认 `"/livez"`）始终返回 200，并在 `HttpServer` 排空期自动豁免避免被 kubelet 误杀；
 * - `readinessPath`（默认 `"/readyz"`）并行运行 `checks` 并受 `timeoutMs` 约束，全绿返回 200、任一失败返回 503。
 */
export function healthCheck(options: HealthCheckOptions = {}): HttpMiddleware {
  assertOptionKeys("healthCheck", options, [
    "livenessPath",
    "readinessPath",
    "checks",
    "timeoutMs",
  ]);
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new HttpDefinitionError("healthCheck timeoutMs must be a positive finite number.");
  }
  const livenessPath =
    options.livenessPath === false ? false : normalizePrefix(options.livenessPath ?? "/livez");
  const readinessPath =
    options.readinessPath === false ? false : normalizePrefix(options.readinessPath ?? "/readyz");
  const checks = Object.entries(options.checks ?? {});

  const middleware: HealthCheckMiddleware = {
    ...(livenessPath === false ? {} : { [HEALTH_LIVENESS_PATH]: livenessPath }),
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (ctx.method !== "GET" && ctx.method !== "HEAD") return next();
      const pathname = normalizePrefix(extractPathname(ctx.request.url));

      if (livenessPath !== false && pathname === livenessPath) {
        return new Response(ctx.method === "HEAD" ? null : '{"status":"ok"}', {
          status: 200,
          headers: HEALTH_JSON_HEADERS,
        });
      }

      if (readinessPath !== false && pathname === readinessPath) {
        const results: Record<string, CheckResult> = {};
        let healthy = true;
        if (checks.length > 0) {
          const settled = await Promise.all(
            checks.map(async ([name, fn]) => [name, await runHealthCheck(fn, timeoutMs)] as const),
          );
          for (const [name, result] of settled) {
            results[name] = result;
            if (result.status !== "ok") healthy = false;
          }
        }
        const status = healthy ? 200 : 503;
        const body =
          ctx.method === "HEAD"
            ? null
            : JSON.stringify({ status: healthy ? "ok" : "error", checks: results });
        return new Response(body, { status, headers: HEALTH_JSON_HEADERS });
      }

      return next();
    },
  };

  probePaths.set(
    middleware.handle,
    [livenessPath, readinessPath].filter((p): p is string => p !== false),
  );
  return middleware;
}

// ---------------------------------------------------------------------------
// 5. CSRF 防护中间件
// ---------------------------------------------------------------------------

/** `csrf()` 双提交 Cookie 模式选项。 */
export interface CsrfDoubleSubmitOptions {
  /** 存放 CSRF Token 的 Cookie 名；默认 `"csrf-token"`。 */
  readonly cookieName?: string;
  /** 客户端回传 CSRF Token 的请求头名；默认 `"x-csrf-token"`。 */
  readonly headerName?: string;
  /** 下发 CSRF Cookie 时的属性；默认 `{ path: "/", sameSite: "lax", httpOnly: false }`。 */
  readonly cookieOptions?: CookieOptions;
}

/** `csrf()` 中间件配置选项。 */
export interface CsrfOptions {
  /** 视为安全（免校验）的 HTTP 方法；默认 `["GET", "HEAD", "OPTIONS"]`。 */
  readonly safeMethods?: readonly string[];
  /** 额外信任的跨站来源白名单（字符串或正则，如前端独立子域）。 */
  readonly trustedOrigins?: readonly (string | RegExp)[];
  /** 是否放行 `Sec-Fetch-Site: same-site`（子域间请求）；默认 `false`。 */
  readonly allowSameSite?: boolean;
  /** 缺少 `Sec-Fetch-Site`、`Origin` 与 `Referer` 时是否拒绝（阻止非浏览器直连）；默认 `false`。 */
  readonly requireOrigin?: boolean;
  /**
   * 启用双提交 Cookie 校验（无状态，无需服务端 Session 存储）：
   * 安全方法缺少 Cookie 时自动下发 32 字节随机令牌，变更方法须在请求头携带一致令牌（恒定时间比对）。
   */
  readonly doubleSubmit?: boolean | CsrfDoubleSubmitOptions;
  /** 返回 `true` 时跳过 CSRF 校验（如 Webhook 回调路由）。 */
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
  /** 校验失败时 `ForbiddenError` (403) 的错误消息；默认 `"CSRF validation failed"`。 */
  readonly message?: string;
}

const DEFAULT_SAFE_METHODS = ["GET", "HEAD", "OPTIONS"] as const;

function parseOriginFromHeader(raw: string | null): string | undefined {
  if (!raw || raw === "null") return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

function requestTargetOrigin(ctx: HttpContext): string | undefined {
  const host = ctx.headers.get("host");
  try {
    const parsed = new URL(ctx.request.url);
    return host ? `${parsed.protocol}//${host}` : parsed.origin;
  } catch {
    return undefined;
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
}

/**
 * 零依赖现代 CSRF 防护中间件（与 Cookie 认证及 CORS 配套使用）：
 * - 基于浏览器 Fetch Metadata（`Sec-Fetch-Site`）与 `Origin` / `Referer` 同源校验拦截跨站伪造写请求；
 * - 可选启用无状态双提交 Cookie（`doubleSubmit: true`）并采用 `timingSafeEqual` 恒定时间比对；
 * - 校验失败抛出 `ForbiddenError` (403)。
 */
export function csrf(options: CsrfOptions = {}): HttpMiddleware {
  assertOptionKeys("csrf", options, [
    "safeMethods",
    "trustedOrigins",
    "allowSameSite",
    "requireOrigin",
    "doubleSubmit",
    "skip",
    "message",
  ]);
  const safeMethods = new Set(
    (options.safeMethods ?? DEFAULT_SAFE_METHODS).map((m) => m.toUpperCase()),
  );
  const trustedOrigins = options.trustedOrigins ?? [];
  const allowSameSite = options.allowSameSite === true;
  const requireOrigin = options.requireOrigin === true;
  const skip = options.skip;
  const message = options.message ?? "CSRF validation failed";

  const dsOpt =
    options.doubleSubmit === true
      ? {}
      : options.doubleSubmit && typeof options.doubleSubmit === "object"
        ? options.doubleSubmit
        : undefined;
  const cookieName = dsOpt?.cookieName ?? "csrf-token";
  const headerName = dsOpt?.headerName ?? "x-csrf-token";
  const cookieOptions: CookieOptions = {
    path: "/",
    sameSite: "lax",
    httpOnly: false,
    ...dsOpt?.cookieOptions,
  };
  if (dsOpt !== undefined && (cookieName.trim().length === 0 || headerName.trim().length === 0)) {
    throw new HttpDefinitionError(
      "csrf doubleSubmit cookieName and headerName must be non-empty strings.",
    );
  }

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      if (skip && (await skip(ctx))) return next();

      if (safeMethods.has(ctx.method)) {
        if (dsOpt !== undefined && !ctx.cookies.has(cookieName)) {
          ctx.cookies.set(cookieName, randomBytes(32).toString("base64url"), cookieOptions);
        }
        return next();
      }

      const originHeader = ctx.headers.get("origin");
      const refererHeader = ctx.headers.get("referer");
      const secFetchSite = ctx.headers.get("sec-fetch-site")?.trim().toLowerCase();
      const sourceOrigin =
        parseOriginFromHeader(originHeader) ?? parseOriginFromHeader(refererHeader);
      const targetOrigin = requestTargetOrigin(ctx);

      const isAllowedOrigin = (origin: string | undefined): boolean => {
        if (origin === undefined) return false;
        if (targetOrigin !== undefined && origin === targetOrigin) return true;
        return trustedOrigins.length > 0 && matchOriginPattern(origin, trustedOrigins);
      };

      // 1. Fetch Metadata / Origin / Referer 来源校验
      if (secFetchSite) {
        const siteAllowed =
          secFetchSite === "same-origin" ||
          secFetchSite === "none" ||
          (allowSameSite && secFetchSite === "same-site");
        if (!siteAllowed && !isAllowedOrigin(sourceOrigin)) {
          throw new ForbiddenError(message);
        }
      } else if (originHeader !== null || refererHeader !== null) {
        if (!isAllowedOrigin(sourceOrigin)) {
          throw new ForbiddenError(message);
        }
      } else if (requireOrigin) {
        throw new ForbiddenError(message);
      }

      // 2. 可选双提交 Cookie 恒定时间比对
      if (dsOpt !== undefined) {
        const cookieToken = ctx.cookies.get(cookieName);
        const headerToken = ctx.headers.get(headerName);
        if (!cookieToken || !headerToken || !constantTimeEquals(cookieToken, headerToken)) {
          throw new ForbiddenError(message);
        }
      }

      return next();
    },
  };
}

// ---------------------------------------------------------------------------
// 6. 请求体大小限制中间件
// ---------------------------------------------------------------------------

/** `bodyLimit()` 中间件配置选项。 */
export interface BodyLimitOptions {
  /** 允许的最大请求体字节数（正整数）。 */
  readonly maxBytes: number;
  /** 超限时返回 `413` 的错误消息；默认 `"Request body exceeds limit"`。 */
  readonly message?: string;
}

/**
 * 路由或全局请求体大小限制中间件：
 * - 优先依据 `Content-Length` 快速拒绝超限请求（零读取）；
 * - 对分块传输（chunked）或未提供 `Content-Length` 的请求体克隆流做有界字节计数，
 *   不消费原始 `ctx.request`，完全兼容下游 Schema 校验与处理器读取；
 * - 超限时抛出 `HttpError(413)`。
 */
export function bodyLimit(options: BodyLimitOptions): HttpMiddleware {
  assertOptionKeys("bodyLimit", options, ["maxBytes", "message"]);
  const { maxBytes } = options;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("bodyLimit maxBytes must be a positive integer.");
  }
  const message = options.message ?? "Request body exceeds limit";

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      const contentLengthHeader = ctx.headers.get("content-length");
      const transferEncoding = ctx.headers.get("transfer-encoding");
      if (ctx instanceof RequestContext && ctx.transportBodyLength !== undefined) {
        if (ctx.transportBodyLength > maxBytes) throw new HttpError(413, message);
        return next();
      }
      if (
        contentLengthHeader !== null &&
        !transferEncoding &&
        Number(contentLengthHeader) > maxBytes
      ) {
        throw new HttpError(413, message);
      }

      const request = ctx.request;
      if (request.body !== null && !request.bodyUsed) {
        const clone = request.clone();
        const reader = clone.body?.getReader();
        if (reader) {
          let total = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.byteLength;
              if (total > maxBytes) {
                try {
                  await reader.cancel();
                } catch {
                  /* ignore cancel error */
                }
                throw new HttpError(413, message);
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
      }

      return next();
    },
  };
}

// ---------------------------------------------------------------------------
// 7. ETag 条件请求缓存协商中间件
// ---------------------------------------------------------------------------

/** `etag()` 中间件配置选项。 */
export interface EtagOptions {
  /** 是否生成弱 ETag（`W/"..."`）；默认 `true`。 */
  readonly weak?: boolean;
  /** 允许计算哈希的最大响应体字节数；默认 `5 MiB`（`5_242_880`），超限响应自动跳过不缓冲。 */
  readonly maxBytes?: number;
}

const DEFAULT_ETAG_MAX_BYTES = 5 * 1024 * 1024;
const NOT_MODIFIED_PRESERVED_HEADERS = [
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
] as const;

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(ifNoneMatch: string | null, etagValue: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalizedTarget = stripWeakPrefix(etagValue);
  for (const candidate of trimmed.split(",")) {
    if (stripWeakPrefix(candidate) === normalizedTarget) return true;
  }
  return false;
}

function buildNotModifiedResponse(source: Response, etagValue: string): Response {
  const headers = new Headers();
  for (const name of NOT_MODIFIED_PRESERVED_HEADERS) {
    const val = source.headers.get(name);
    if (val !== null) headers.set(name, val);
  }
  headers.set("etag", etagValue);
  for (const cookie of source.headers.getSetCookie()) {
    headers.append("set-cookie", cookie);
  }
  return new Response(null, { status: 304, headers });
}

/**
 * 零依赖 ETag 与条件请求中间件（RFC 9110）：
 * - 对 `GET` / `HEAD` 的 2xx 可缓存响应计算确定性 SHA-256 ETag（自动跳过 SSE 流、`no-store` 与超限大响应）；
 * - 命中请求 `If-None-Match` 时返回 `304 Not Modified` 并按规范剥离响应体、保留缓存相关响应头。
 */
export function etag(options: EtagOptions = {}): HttpMiddleware {
  assertOptionKeys("etag", options, ["weak", "maxBytes"]);
  const weak = options.weak !== false;
  const maxBytes = options.maxBytes ?? DEFAULT_ETAG_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("etag maxBytes must be a positive integer.");
  }

  return {
    async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
      const response = await next();
      if (ctx.method !== "GET" && ctx.method !== "HEAD") return response;
      if (response.status < 200 || response.status >= 300 || response.status === 204)
        return response;

      const contentType = response.headers.get("content-type");
      if (contentType && contentType.toLowerCase().startsWith("text/event-stream")) return response;

      const cacheControl = response.headers.get("cache-control");
      if (cacheControl && /\bno-store\b/i.test(cacheControl)) return response;

      const existingTag = response.headers.get("etag");
      if (existingTag) {
        if (matchesIfNoneMatch(ctx.headers.get("if-none-match"), existingTag)) {
          return buildNotModifiedResponse(response, existingTag);
        }
        return response;
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) return response;
      }

      if (response.body === null) return response;
      const clone = response.clone();
      const reader = clone.body?.getReader();
      if (!reader) return response;

      const hasher = new Bun.CryptoHasher("sha256");
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* ignore cancel error */
            }
            return response;
          }
          hasher.update(value);
        }
      } finally {
        reader.releaseLock();
      }

      const digest = Buffer.from(hasher.digest()).toString("base64url").slice(0, 27);
      const tag = weak
        ? `W/"${total.toString(16)}-${digest}"`
        : `"${total.toString(16)}-${digest}"`;

      if (matchesIfNoneMatch(ctx.headers.get("if-none-match"), tag)) {
        return buildNotModifiedResponse(response, tag);
      }

      return mutateResponseHeaders(response, (headers) => {
        headers.set("etag", tag);
      });
    },
  };
}
