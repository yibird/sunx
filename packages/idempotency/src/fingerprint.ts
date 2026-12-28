import type { HttpContext } from "@sunxjs/http";
import type { SerializedHttpResponse } from "./contracts.ts";
import { IdempotencyKeyError } from "./errors.ts";
import { isString, isUint8Array } from "@sunxjs/core/internal";

/** 默认忽略缓存的 hop-by-hop 与敏感响应头（小写）。 */
export const DEFAULT_IGNORED_RESPONSE_HEADERS: readonly string[] = Object.freeze([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "date",
  "set-cookie",
  "content-length",
]);

/** 不允许携带非空 body 的 HTTP 状态码（Fetch Response 规范要求）。 */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** 控制字符检测正则（含 CR、LF、NUL 等 ASCII 控制字符）。 */
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

/** 内部符号：在进程内 `MemoryIdempotencyStore` 与 `deserializeHttpResponse` 间直传原始 `Uint8Array`，免除 Base64 编解码开销。 */
export const RAW_BODY_BYTES = Symbol.for("sunx.idempotency.rawBodyBytes");

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pathnameFromUrl(url: string): string {
  const schemeEnd = url.indexOf("://");
  const pathStart = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  let pathEnd = url.length;
  const queryIndex = url.indexOf("?", pathStart);
  if (queryIndex !== -1 && queryIndex < pathEnd) pathEnd = queryIndex;
  const hashIndex = url.indexOf("#", pathStart);
  if (hashIndex !== -1 && hashIndex < pathEnd) pathEnd = hashIndex;
  return url.slice(pathStart, pathEnd);
}

export function attachRawBodyBytes(
  serialized: SerializedHttpResponse,
  bytes: Uint8Array,
): SerializedHttpResponse {
  Object.defineProperty(serialized, RAW_BODY_BYTES, {
    value: bytes,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return serialized;
}

export function getRawBodyBytes(value: unknown): Uint8Array | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as Record<symbol, unknown>)[RAW_BODY_BYTES];
  return isUint8Array(raw) ? raw : undefined;
}

/** 校验并裁剪幂等键：拒绝空字符串、超长键以及包含控制字符的非法输入。 */
export function normalizeIdempotencyKey(rawKey: string, maxKeyLength: number): string {
  if (!isString(rawKey)) {
    throw new IdempotencyKeyError("Idempotency key must be a string.");
  }
  if (CONTROL_CHAR_RE.test(rawKey)) {
    throw new IdempotencyKeyError("Idempotency key must not contain control characters.");
  }
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    throw new IdempotencyKeyError("Idempotency key must not be empty.");
  }
  if (trimmed.length > maxKeyLength) {
    throw new IdempotencyKeyError(
      `Idempotency key exceeds maximum length of ${maxKeyLength} characters.`,
    );
  }
  return trimmed;
}

/**
 * 组合内部存储键：按可选 `keyPrefix`、路由范围与调用主体作用域隔离，
 * 避免不同端点或不同认证用户使用相同客户端 Key 时发生碰撞。
 */
export function buildStorageKey(parts: {
  readonly rawKey: string;
  readonly keyPrefix?: string;
  readonly routeScope?: string;
  readonly scope?: string;
}): string {
  const segments: string[] = [];
  if (parts.keyPrefix !== undefined && parts.keyPrefix.length > 0) {
    segments.push(parts.keyPrefix);
  }
  if (parts.routeScope !== undefined && parts.routeScope.length > 0) {
    segments.push(parts.routeScope);
  }
  if (parts.scope !== undefined && parts.scope.length > 0) {
    segments.push(parts.scope);
  }
  segments.push(parts.rawKey);
  return segments.join(":");
}

/**
 * 读取最多 `maxBytes` 的字节流，防止恶意大请求体或大响应体导致内存飙升。
 * 返回 `{ bytes, truncated }`。
 */
export async function readBodyBounded(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ readonly bytes: Uint8Array; readonly truncated: boolean }> {
  if (stream === null) {
    return { bytes: new Uint8Array(0), truncated: false };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // 取消已结束或中断的流时忽略异常
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return { bytes: new Uint8Array(0), truncated };
  }
  if (chunks.length === 1) {
    return { bytes: chunks[0]!, truncated };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, truncated };
}

/**
 * 计算确定性 HTTP 请求 SHA-256 指纹：
 * - 覆盖方法、路径、排序后的查询参数、Content-Type 与克隆后的完整原始请求体；
 * - 流式分块直写 `Bun.CryptoHasher("sha256")`，零请求体整包预分配，消除 >1 MiB 前缀碰撞；
 * - 仅读取 `ctx.req.clone()`，绝不消费原始 `ctx.req`，兼容 `@sunxjs/http` 输入校验与处理器读取。
 */
export async function computeRequestFingerprint(
  ctx: HttpContext,
  _maxBodyBytes?: number,
): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(ctx.method);
  hasher.update("\0");
  hasher.update(pathnameFromUrl(ctx.req.url));
  hasher.update("\0");

  // 对 query 参数按确定性码点序排列，避免键顺序差异及 locale 抖动引起误报
  const queryEntries = [...ctx.query.entries()].sort((a, b) =>
    a[0] === b[0] ? compareCodePoint(a[1], b[1]) : compareCodePoint(a[0], b[0]),
  );
  for (const [k, v] of queryEntries) {
    hasher.update(k);
    hasher.update("=");
    hasher.update(v);
    hasher.update("&");
  }
  hasher.update("\0");

  const contentType = (ctx.headers.get("content-type") ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  hasher.update(contentType);
  hasher.update("\0");

  const request = ctx.req;
  const contentLength = request.headers.get("content-length")?.trim();
  const transferEncoding = request.headers.get("transfer-encoding");
  const hasBody =
    request.body !== null &&
    !request.bodyUsed &&
    (Boolean(transferEncoding) || contentLength !== "0");

  if (hasBody) {
    const clone = request.clone();
    const stream = clone.body;
    if (stream !== null) {
      const reader = stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined && value.byteLength > 0) {
            hasher.update(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
  }

  return hasher.digest("hex");
}

/**
 * 将 `Response` 克隆并序列化为可存入 Redis/内存的 `SerializedHttpResponse`。
 * 若响应体超过 `maxResponseBytes`，返回 `{ tooLarge: true, size }` 而不破坏原始 `response`。
 */
export async function serializeHttpResponse(
  response: Response,
  options: {
    readonly maxResponseBytes: number;
    readonly ignoredHeaders: ReadonlySet<string>;
    readonly allowedHeaders?: ReadonlySet<string>;
    readonly preferRawBytes?: boolean;
  },
): Promise<
  | { readonly tooLarge: false; readonly serialized: SerializedHttpResponse }
  | { readonly tooLarge: true; readonly size: number }
> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > options.maxResponseBytes) {
      return { tooLarge: true, size: declared };
    }
  }

  let bodyBytes: Uint8Array;
  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    bodyBytes = new Uint8Array(0);
  } else {
    const clone = response.clone();
    const { bytes, truncated } = await readBodyBounded(clone.body, options.maxResponseBytes);
    if (truncated) {
      return { tooLarge: true, size: options.maxResponseBytes + 1 };
    }
    bodyBytes = bytes;
  }

  const headers: Array<readonly [string, string]> = [];
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (options.ignoredHeaders.has(lower)) return;
    if (options.allowedHeaders !== undefined && !options.allowedHeaders.has(lower)) return;
    headers.push([name, value]);
  });

  if (options.preferRawBytes) {
    const serialized: SerializedHttpResponse = {
      status: response.status,
      statusText: response.statusText,
      headers,
      bodyBase64: "",
    };
    attachRawBodyBytes(serialized, bodyBytes);
    return {
      tooLarge: false,
      serialized,
    };
  }

  const bodyBase64 = bodyBytes.byteLength === 0 ? "" : Buffer.from(bodyBytes).toString("base64");
  return {
    tooLarge: false,
    serialized: {
      status: response.status,
      statusText: response.statusText,
      headers,
      bodyBase64,
    },
  };
}

/** 将存储的 `SerializedHttpResponse` 还原为标准 `Response`，并附加重放标记响应头。 */
export function deserializeHttpResponse(
  serialized: SerializedHttpResponse,
  extraHeaders: ReadonlyArray<readonly [string, string]> = [],
): Response {
  const headers = new Headers();
  for (const [name, value] of serialized.headers) {
    headers.append(name, value);
  }
  for (const [name, value] of extraHeaders) {
    headers.set(name, value);
  }

  if (NULL_BODY_STATUSES.has(serialized.status)) {
    return new Response(null, {
      status: serialized.status,
      statusText: serialized.statusText,
      headers,
    });
  }

  const rawBytes = getRawBodyBytes(serialized);
  const body =
    rawBytes !== undefined
      ? rawBytes
      : serialized.bodyBase64.length === 0
        ? new Uint8Array(0)
        : Uint8Array.from(Buffer.from(serialized.bodyBase64, "base64"));

  return new Response(body, {
    status: serialized.status,
    statusText: serialized.statusText,
    headers,
  });
}

/** 安全地向 `Response` 附加响应头；若原响应头不可变则无损克隆。 */
export function attachResponseHeaders(
  response: Response,
  headersToSet: ReadonlyArray<readonly [string, string]>,
): Response {
  if (headersToSet.length === 0) return response;
  try {
    for (const [name, value] of headersToSet) {
      response.headers.set(name, value);
    }
    return response;
  } catch {
    const clonedHeaders = new Headers(response.headers);
    for (const [name, value] of headersToSet) {
      clonedHeaders.set(name, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: clonedHeaders,
    });
  }
}
