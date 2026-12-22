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

export type ProxyTarget =
  string | URL | ((ctx: HttpContext) => string | URL | Promise<string | URL>);

export type ProxyHeaderMutations =
  | Readonly<Record<string, string | null>>
  | ((ctx: HttpContext) => Readonly<Record<string, string | null>>);

export type ProxyResponseHeaderMutations =
  | Readonly<Record<string, string | null>>
  | ((res: Response, ctx: HttpContext) => Readonly<Record<string, string | null>>);

export interface ProxyOptions {
  /** 上游目标服务地址（如 `"http://127.0.0.1:4001"`）或按请求动态解析函数（动态模式必须配合 `allowedOrigins`）。 */
  readonly target: ProxyTarget;
  /**
   * SSRF 源白名单（如 `["http://users.internal:4001", "http://orders.internal:4002"]`）。
   * 静态 `target` 默认自动锁定为该 `target` 的 `origin`；动态 `target` 函数模式下为必填项。
   */
  readonly allowedOrigins?: readonly string[];
  /** 仅代理匹配该路径前缀的请求（默认 `"/"`；未命中请求走零 `Promise` 同步快速路径透传给本地路由）。 */
  readonly prefix?: string;
  /** 转发至上游前是否剥离 `prefix` 前缀（默认 `false`）。 */
  readonly stripPrefix?: boolean;
  /** 自定义路径（可含查询串）重写函数，不允许改写协议或目标主机源。 */
  readonly rewrite?: (path: string, ctx: HttpContext) => string;
  /** 上游网关超时时间（毫秒，默认 `30_000`；超时返回 `504 Gateway Timeout`，设为 `0` 禁用代理层独立超时）。 */
  readonly timeoutMs?: number;
  /** 是否附加 `X-Forwarded-For` / `Proto` / `Host` / `Port`（及 `Prefix`）头（默认 `true`）。 */
  readonly xfwd?: boolean;
  /** 是否信任并追加客户端已携带的 `X-Forwarded-*` 链（默认 `false`，直接基于 `ctx.ip` 覆盖以防伪造）。 */
  readonly trustProxyChain?: boolean;
  /** 是否将上游请求的 `Host` 头替换为目标源 `host`（默认 `true`）。 */
  readonly changeOrigin?: boolean;
  /** 是否将上游 `3xx` 响应 `Location` 中的上游内部源重写回当前网关地址（默认 `true`）。 */
  readonly rewriteLocation?: boolean;
  /** 注入或删除（设为 `null`）转发给上游的请求头。 */
  readonly headers?: ProxyHeaderMutations;
  /** 注入或删除（设为 `null`）返回给客户端的响应头。 */
  readonly responseHeaders?: ProxyResponseHeaderMutations;
  /** 按请求跳过反向代理并同步交由下游路由处理的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
}

const ALLOWED_KEYS = [
  "target",
  "allowedOrigins",
  "prefix",
  "stripPrefix",
  "rewrite",
  "timeoutMs",
  "xfwd",
  "trustProxyChain",
  "changeOrigin",
  "rewriteLocation",
  "headers",
  "responseHeaders",
  "skip",
] as const;

/** RFC 9110 §7.6.1 / RFC 7230 §6.1 hop-by-hop headers that MUST NOT be forwarded by proxies. */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

const TIMEOUT_REASON = Symbol("sunx.http.proxy.timeout");

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("proxy options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`proxy: unknown option "${key}".`);
    }
  }
}

function normalizePrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.endsWith("/") ? withLead.slice(0, -1) : withLead;
}

function parseHttpUrl(input: string | URL, label: string, startup: boolean): URL {
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(String(input).trim());
  } catch {
    throw startup
      ? new HttpDefinitionError(`${label} must be a valid absolute http:// or https:// URL.`)
      : new ForbiddenError(`${label} is not a valid upstream URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw startup
      ? new HttpDefinitionError(`${label} protocol must be "http:" or "https:".`)
      : new ForbiddenError("Upstream protocol must be http: or https:.");
  }
  if (parsed.username || parsed.password) {
    throw startup
      ? new HttpDefinitionError(`${label} must not embed URL credentials.`)
      : new ForbiddenError("Upstream URL must not contain embedded credentials.");
  }
  return parsed;
}

function normalizeOriginEntry(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HttpDefinitionError(
      "proxy allowedOrigins entries must be non-empty URL/origin strings.",
    );
  }
  const u = parseHttpUrl(raw, "proxy allowedOrigins entry", true);
  if (u.pathname !== "/" || u.search || u.hash) {
    throw new HttpDefinitionError(
      `proxy allowedOrigins entry "${raw}" must be a bare origin (scheme://host[:port]) without path or query.`,
    );
  }
  return u.origin;
}

/**
 * Clones `source` headers while stripping all RFC 9110 §7.6.1 hop-by-hop headers AND any header
 * field names dynamically nominated inside `Connection`.
 */
export function cloneFilteredHeaders(source: Headers, dropHost: boolean): Headers {
  let nominated: Set<string> | undefined;
  const conn = source.get("connection");
  if (conn) {
    let start = 0;
    while (start < conn.length) {
      let comma = conn.indexOf(",", start);
      if (comma === -1) comma = conn.length;
      const token = conn.slice(start, comma).trim().toLowerCase();
      if (token) (nominated ??= new Set()).add(token);
      start = comma + 1;
    }
  }

  const out = new Headers();
  source.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (dropHost && lower === "host") return;
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    if (nominated?.has(lower)) return;
    out.append(key, value);
  });

  if (typeof source.getSetCookie === "function") {
    const setCookies = source.getSetCookie();
    if (setCookies.length > 0) {
      out.delete("set-cookie");
      for (let i = 0; i < setCookies.length; i++) {
        out.append("set-cookie", setCookies[i]!);
      }
    }
  }
  return out;
}

function extractRawSearch(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return "";
  const h = url.indexOf("#", q);
  return h === -1 ? url.slice(q) : url.slice(q, h);
}

function extractRequestOriginMeta(
  reqUrl: string,
  hostHeader: string | null,
): {
  readonly proto: "http" | "https";
  readonly host: string;
  readonly port: string;
} {
  const isHttps = reqUrl.startsWith("https:");
  const proto = isHttps ? "https" : "http";
  let host = hostHeader?.trim() || "";
  if (!host) {
    const schemeEnd = reqUrl.indexOf("://");
    if (schemeEnd !== -1) {
      const start = schemeEnd + 3;
      const slash = reqUrl.indexOf("/", start);
      const q = reqUrl.indexOf("?", start);
      const end =
        slash === -1 ? (q === -1 ? reqUrl.length : q) : q === -1 ? slash : Math.min(slash, q);
      host = reqUrl.slice(start, end);
    }
  }

  let port = isHttps ? "443" : "80";
  if (host.startsWith("[")) {
    const closeBracket = host.indexOf("]");
    if (closeBracket !== -1 && host.charCodeAt(closeBracket + 1) === 58) {
      const p = host.slice(closeBracket + 2);
      if (p) port = p;
    }
  } else {
    const colon = host.indexOf(":");
    if (colon !== -1) {
      const p = host.slice(colon + 1);
      if (p) port = p;
    }
  }
  return { proto, host, port };
}

function joinProxyPath(basePath: string, subPath: string): string {
  const cleanBase =
    basePath === "/" ? "" : basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  // Collapse leading `//` so upstream path can never be misinterpreted as scheme-relative authority
  let i = 0;
  while (i < cleanSub.length && cleanSub.charCodeAt(i) === 47) i++;
  const normalizedSub = i <= 1 ? cleanSub : `/${cleanSub.slice(i)}`;
  const combined = `${cleanBase}${normalizedSub}`;
  return combined || "/";
}

function applyHeaderMutations(
  headers: Headers,
  mutations: Readonly<Record<string, string | null>>,
): void {
  const keys = Object.keys(mutations);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    const v = mutations[k];
    if (v === null) headers.delete(k);
    else if (v !== undefined) headers.set(k, v);
  }
}

function rewriteUpstreamLocation(
  location: string,
  upstreamOrigin: string,
  upstreamBasePath: string,
  clientProto: string,
  clientHost: string,
  mountPrefix: string,
  strippedPrefix: boolean,
): string {
  if (!clientHost || !location.startsWith(upstreamOrigin)) return location;
  const rest = location.slice(upstreamOrigin.length);
  if (rest !== "" && !rest.startsWith("/") && !rest.startsWith("?") && !rest.startsWith("#")) {
    return location;
  }
  let mappedPath = rest || "/";
  const cleanUpstreamBase =
    upstreamBasePath !== "/" && upstreamBasePath.endsWith("/")
      ? upstreamBasePath.slice(0, -1)
      : upstreamBasePath;
  if (
    cleanUpstreamBase &&
    cleanUpstreamBase !== "/" &&
    (mappedPath === cleanUpstreamBase || mappedPath.startsWith(`${cleanUpstreamBase}/`))
  ) {
    mappedPath = mappedPath.slice(cleanUpstreamBase.length) || "/";
  }
  if (strippedPrefix && mountPrefix !== "/") {
    mappedPath = mappedPath === "/" ? mountPrefix : `${mountPrefix}${mappedPath}`;
  }
  return `${clientProto}://${clientHost}${mappedPath}`;
}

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
