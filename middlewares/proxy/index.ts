// @sunxjs/transform-ignore
import {
  BadRequestError,
  ForbiddenError,
  HttpDefinitionError,
  HttpError,
  HttpStatus,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";
import { type ProxyOptions, assertOptionKeys } from "./src/options.ts";
import {
  normalizePrefix,
  parseHttpUrl,
  normalizeOriginEntry,
  extractRawSearch,
  extractRequestOriginMeta,
  joinProxyPath,
  rewriteUpstreamLocation,
} from "./src/url.ts";
import { cloneFilteredHeaders, applyHeaderMutations } from "./src/headers.ts";

export type {
  ProxyTarget,
  ProxyHeaderMutations,
  ProxyResponseHeaderMutations,
  ProxyOptions,
} from "./src/options.ts";
export { cloneFilteredHeaders } from "./src/headers.ts";

const TIMEOUT_REASON = Symbol("sunx.http.proxy.timeout");

/**
 * 零缓冲流式 HTTP 反向代理与 API 网关中间件，由 Bun 原生 `fetch()` 驱动：
 * - 请求体（`ctx.request.body`）与响应体（`upstreamRes.body`）全程 `ReadableStream` 直通，启用 `decompress: false` 免除压缩负载二次编解码与内存缓冲
 * - 双向剥离 RFC 9110 §7.6.1 逐跳头与 `Connection` 动态提名头（并在剥离后写入 `X-Forwarded-*`，免疫 `Connection` 头走私）
 * - 强制执行上游超时（`504 Gateway Timeout`）与上游连接失败映射（`502 Bad Gateway`）
 * - 严格锁定上游 `Origin` 白名单并关闭服务端重定向跟随（`redirect: "manual"`），彻底阻断 SSRF
 * - 标记 `sync: true`：未命中 `prefix` 或 `skip` 的请求保持零 `Promise` 同步快速路径
 */
export function proxy(options: ProxyOptions): HttpMiddleware {
  assertOptionKeys(options);
  const rawTarget = options.target;
  const isDynamicTarget = typeof rawTarget === "function";
  if (!isDynamicTarget && typeof rawTarget !== "string" && !(rawTarget instanceof URL)) {
    throw new HttpDefinitionError("proxy target must be a URL string, URL instance, or function.");
  }

  const staticBaseUrl = isDynamicTarget
    ? undefined
    : parseHttpUrl(rawTarget as string | URL, "proxy target", true);

  const allowedOrigins = new Set<string>();
  if (options.allowedOrigins !== undefined) {
    if (!Array.isArray(options.allowedOrigins) || options.allowedOrigins.length === 0) {
      throw new HttpDefinitionError("proxy allowedOrigins must be a non-empty array of origins.");
    }
    for (let i = 0; i < options.allowedOrigins.length; i++) {
      allowedOrigins.add(normalizeOriginEntry(options.allowedOrigins[i]!));
    }
  }
  if (staticBaseUrl !== undefined) {
    allowedOrigins.add(staticBaseUrl.origin);
  } else if (allowedOrigins.size === 0) {
    throw new HttpDefinitionError(
      "proxy requires a non-empty allowedOrigins allowlist when target is a dynamic function (SSRF protection).",
    );
  }

  const prefix = normalizePrefix(options.prefix ?? "/");
  const stripPrefix = options.stripPrefix === true;
  const rewrite = options.rewrite;
  if (rewrite !== undefined && typeof rewrite !== "function") {
    throw new HttpDefinitionError("proxy rewrite must be a function.");
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new HttpDefinitionError("proxy timeoutMs must be a non-negative finite number.");
  }
  const xfwd = options.xfwd !== false;
  const trustProxyChain = options.trustProxyChain === true;
  const changeOrigin = options.changeOrigin !== false;
  const rewriteLocation = options.rewriteLocation !== false;
  const reqHeadersOpt = options.headers;
  if (
    reqHeadersOpt !== undefined &&
    typeof reqHeadersOpt !== "function" &&
    (typeof reqHeadersOpt !== "object" || reqHeadersOpt === null || Array.isArray(reqHeadersOpt))
  ) {
    throw new HttpDefinitionError("proxy headers must be a plain object or function.");
  }
  const resHeadersOpt = options.responseHeaders;
  if (
    resHeadersOpt !== undefined &&
    typeof resHeadersOpt !== "function" &&
    (typeof resHeadersOpt !== "object" || resHeadersOpt === null || Array.isArray(resHeadersOpt))
  ) {
    throw new HttpDefinitionError("proxy responseHeaders must be a plain object or function.");
  }
  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("proxy skip must be a function.");
  }

  const forwardAsync = async (ctx: HttpContext): Promise<Response> => {
    const reqPath = ctx.path;
    if (reqPath.includes("\0") || reqPath.includes("\\")) {
      throw new BadRequestError("Invalid proxy request path.");
    }

    const baseTarget =
      staticBaseUrl ??
      parseHttpUrl(
        await (rawTarget as (c: HttpContext) => string | URL | Promise<string | URL>)(ctx),
        "Dynamic proxy target",
        false,
      );

    if (!allowedOrigins.has(baseTarget.origin)) {
      throw new ForbiddenError("Proxy target origin is not permitted by allowedOrigins.");
    }

    let subPath = stripPrefix && prefix !== "/" ? reqPath.slice(prefix.length) || "/" : reqPath;
    let search = extractRawSearch(ctx.request.url);

    if (rewrite !== undefined) {
      const rewritten = rewrite(subPath, ctx);
      if (
        typeof rewritten !== "string" ||
        !rewritten ||
        rewritten.includes("\0") ||
        rewritten.includes("\\")
      ) {
        throw new BadRequestError("Invalid rewritten proxy path.");
      }
      // Block protocol or scheme-relative authority overrides (`http://...`, `https://...`, `//evil`)
      if (rewritten.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rewritten)) {
        throw new ForbiddenError("Proxy rewrite must not alter target origin or protocol.");
      }
      const qIdx = rewritten.indexOf("?");
      if (qIdx !== -1) {
        subPath = rewritten.slice(0, qIdx) || "/";
        search = rewritten.slice(qIdx);
      } else {
        subPath = rewritten;
      }
    }

    const upstreamUrl = new URL(baseTarget.href);
    upstreamUrl.username = "";
    upstreamUrl.password = "";
    upstreamUrl.hash = "";
    upstreamUrl.pathname = joinProxyPath(baseTarget.pathname, subPath);
    upstreamUrl.search = search;

    // Final SSRF invariant lock before touching network
    if (
      (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") ||
      !allowedOrigins.has(upstreamUrl.origin)
    ) {
      throw new ForbiddenError("Upstream target origin is not permitted.");
    }

    // 1. Strip RFC 9110 hop-by-hop + Connection-nominated headers FIRST
    const outReqHeaders = cloneFilteredHeaders(ctx.headers, changeOrigin);
    if (!changeOrigin) {
      const origHost = ctx.headers.get("host");
      if (origHost) outReqHeaders.set("host", origHost);
    }

    // 2. Attach X-Forwarded-* AFTER hop-by-hop stripping (defeats `Connection: X-Forwarded-For` smuggling)
    const originMeta = extractRequestOriginMeta(ctx.request.url, ctx.headers.get("host"));
    if (xfwd) {
      const clientIp = ctx.ip;
      if (trustProxyChain) {
        const prevXff = ctx.headers.get("x-forwarded-for");
        if (prevXff && clientIp) outReqHeaders.set("x-forwarded-for", `${prevXff}, ${clientIp}`);
        else if (prevXff) outReqHeaders.set("x-forwarded-for", prevXff);
        else if (clientIp) outReqHeaders.set("x-forwarded-for", clientIp);

        if (!outReqHeaders.has("x-forwarded-proto")) {
          outReqHeaders.set("x-forwarded-proto", originMeta.proto);
        }
        if (!outReqHeaders.has("x-forwarded-host") && originMeta.host) {
          outReqHeaders.set("x-forwarded-host", originMeta.host);
        }
        if (!outReqHeaders.has("x-forwarded-port")) {
          outReqHeaders.set("x-forwarded-port", originMeta.port);
        }
      } else {
        if (clientIp) outReqHeaders.set("x-forwarded-for", clientIp);
        else outReqHeaders.delete("x-forwarded-for");
        outReqHeaders.set("x-forwarded-proto", originMeta.proto);
        if (originMeta.host) outReqHeaders.set("x-forwarded-host", originMeta.host);
        else outReqHeaders.delete("x-forwarded-host");
        outReqHeaders.set("x-forwarded-port", originMeta.port);
      }
      if (stripPrefix && prefix !== "/") {
        outReqHeaders.set("x-forwarded-prefix", prefix);
      }
    }

    if (reqHeadersOpt !== undefined) {
      const mutations = typeof reqHeadersOpt === "function" ? reqHeadersOpt(ctx) : reqHeadersOpt;
      applyHeaderMutations(outReqHeaders, mutations);
    }

    const method = ctx.method;
    const hasBody = method !== "GET" && method !== "HEAD" && ctx.request.body !== null;

    const abortCtrl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        abortCtrl.abort(TIMEOUT_REASON);
      }, timeoutMs);
      timer.unref?.();
    }
    const offAbort = ctx.onAbort((reason) => {
      abortCtrl.abort(reason);
    });

    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(upstreamUrl.href, {
        method,
        headers: outReqHeaders,
        body: hasBody ? ctx.request.body : undefined,
        redirect: "manual",
        signal: abortCtrl.signal,
        // Prevent Bun fetch from decompressing upstream payload while leaving Content-Encoding set
        decompress: false,
      } as RequestInit);
    } catch (cause) {
      if (timedOut || abortCtrl.signal.reason === TIMEOUT_REASON) {
        throw new HttpError(HttpStatus.GATEWAY_TIMEOUT, "Gateway Timeout");
      }
      throw new HttpError(HttpStatus.BAD_GATEWAY, "Bad Gateway", { cause });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      offAbort();
    }

    const outResHeaders = cloneFilteredHeaders(upstreamRes.headers, false);
    if (rewriteLocation) {
      const loc = outResHeaders.get("location");
      if (loc) {
        outResHeaders.set(
          "location",
          rewriteUpstreamLocation(
            loc,
            upstreamUrl.origin,
            baseTarget.pathname,
            originMeta.proto,
            originMeta.host,
            prefix,
            stripPrefix,
          ),
        );
      }
    }

    if (resHeadersOpt !== undefined) {
      const mutations =
        typeof resHeadersOpt === "function" ? resHeadersOpt(upstreamRes, ctx) : resHeadersOpt;
      applyHeaderMutations(outResHeaders, mutations);
    }

    return new Response(method === "HEAD" ? null : upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: outResHeaders,
    });
  };

  return {
    name: "sunx:http-proxy",
    sync: true,
    ...(prefix !== "/" ? { pathPrefix: prefix } : {}),
    handle(ctx, next) {
      if (prefix !== "/") {
        const reqPath = ctx.path;
        if (reqPath !== prefix && !reqPath.startsWith(`${prefix}/`)) {
          return (next as HttpSyncNext)();
        }
      }
      if (skip?.(ctx)) {
        return (next as HttpSyncNext)();
      }
      return forwardAsync(ctx);
    },
  };
}

/** `proxy` 的语义化别名。 */
export const reverseProxy = proxy;
