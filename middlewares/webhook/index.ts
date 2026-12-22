// @sunxjs/transform-ignore
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createStateKey,
  defineContextProperty,
  HttpDefinitionError,
  HttpError,
  HttpStatus,
  UnauthorizedError,
  type HttpContext,
  type HttpMiddleware,
} from "@sunxjs/http";

export type WebhookSecret = string | Uint8Array;
export type WebhookPreset = "hmac" | "standard" | "stripe" | "github";
export type WebhookAlgorithm = "sha256" | "sha512";
export type WebhookEncoding = "hex" | "base64" | "base64url";

export interface WebhookContext {
  readonly verified: true;
  /** 参与 `timingSafeEqual` 验签的精确原始请求体字节。 */
  readonly rawBody: Uint8Array;
  /** 经重放时间窗口校验的秒级 Unix 时间戳（禁用时间戳头时为 `undefined`）。 */
  readonly timestamp: number | undefined;
  /** Webhook 投递/消息 ID（如 `webhook-id`、`x-webhook-id`、`x-github-delivery`）。 */
  readonly id: string | undefined;
  /** 验签命中的签名摘要文本。 */
  readonly signature: string;
  /** 命中的密钥在轮换列表中的索引（单密钥时恒为 `0`）。 */
  readonly matchedSecretIndex: number;
  /** 按 UTF-8 解码原始请求体文本（结果惰性缓存）。 */
  text(): string;
  /** 按 JSON 解析原始请求体（结果惰性缓存）。 */
  json<T = unknown>(): T;
}

declare module "@sunxjs/http" {
  interface HttpContext {
    /** 由 `@sunxjs/http-webhook` 验签通过后注入的 Webhook 元信息与原始字节负载。 */
    readonly webhook?: WebhookContext;
  }
}

export interface WebhookOptions {
  /** 单个密钥或按新到旧排列的多密钥轮换列表。 */
  readonly secret: WebhookSecret | readonly WebhookSecret[];
  /** 内置签名协议预设（默认 `"hmac"`；可选 `"standard"`、`"stripe"`、`"github"`）。 */
  readonly preset?: WebhookPreset;
  /** HMAC 哈希算法（默认 `"sha256"`）。 */
  readonly algorithm?: WebhookAlgorithm;
  /** 签名摘要编码格式（`"hmac"` / `"stripe"` / `"github"` 默认 `"hex"`，`"standard"` 默认 `"base64"`）。 */
  readonly encoding?: WebhookEncoding;
  /** 自定义签名请求头名。 */
  readonly signatureHeader?: string;
  /** 自定义时间戳请求头名；设为 `false` 可禁用时间戳提取与重放窗口检查。 */
  readonly timestampHeader?: string | false;
  /** 自定义事件 ID 请求头名。 */
  readonly idHeader?: string | false;
  /** 允许的最大时间戳偏差秒数（默认 `300` 秒，即 ±5 分钟；设为 `0` 在保留时间戳签名的同时跳过窗口判断）。 */
  readonly toleranceSec?: number;
  /** 允许的最大原始请求体字节数（默认 `5 MiB`）。 */
  readonly maxBytes?: number;
  /** 可选时钟函数（返回毫秒级 `Date.now()`，便于确定性测试）。 */
  readonly now?: () => number;
  /** 按请求跳过 Webhook 验签的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
}

export interface SignWebhookInput {
  readonly secret: WebhookSecret;
  readonly payload: string | Uint8Array;
  readonly preset?: WebhookPreset;
  readonly algorithm?: WebhookAlgorithm;
  readonly encoding?: WebhookEncoding;
  readonly timestamp?: number;
  readonly id?: string;
  readonly signatureHeader?: string;
  readonly timestampHeader?: string | false;
  readonly idHeader?: string | false;
}

export interface SignedWebhookResult {
  readonly signature: string;
  readonly timestamp: number | undefined;
  readonly id: string | undefined;
  readonly headers: Record<string, string>;
}

const WEBHOOK_STATE_KEY = createStateKey<WebhookContext>("sunx.http.webhook");
defineContextProperty("webhook", WEBHOOK_STATE_KEY);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

const ALLOWED_KEYS = [
  "secret",
  "preset",
  "algorithm",
  "encoding",
  "signatureHeader",
  "timestampHeader",
  "idHeader",
  "toleranceSec",
  "maxBytes",
  "now",
  "skip",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("webhook options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`webhook: unknown option "${key}".`);
    }
  }
}

function normalizeSecretBytes(secret: WebhookSecret, preset: WebhookPreset): Uint8Array {
  if (secret instanceof Uint8Array) {
    if (secret.byteLength === 0) {
      throw new HttpDefinitionError("webhook secret Uint8Array must not be empty.");
    }
    return secret;
  }
  if (typeof secret !== "string" || secret.length === 0) {
    throw new HttpDefinitionError("webhook secret must be a non-empty string or Uint8Array.");
  }
  if (preset === "standard" && secret.startsWith("whsec_")) {
    const rawB64 = secret.slice(6);
    if (!rawB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
      throw new HttpDefinitionError("webhook standard whsec_ secret contains invalid base64.");
    }
    const decoded = new Uint8Array(Buffer.from(rawB64, "base64"));
    if (decoded.byteLength === 0) {
      throw new HttpDefinitionError("webhook standard whsec_ secret decoded to empty bytes.");
    }
    return decoded;
  }
  return UTF8_ENCODER.encode(secret);
}

function decodeHexStrict(hex: string, expectedLen: number): Uint8Array | undefined {
  if (hex.length !== expectedLen * 2) return undefined;
  const out = new Uint8Array(expectedLen);
  for (let i = 0; i < expectedLen; i++) {
    const hi = hexChar(hex.charCodeAt(i * 2));
    const lo = hexChar(hex.charCodeAt(i * 2 + 1));
    if (hi === -1 || lo === -1) return undefined;
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function hexChar(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function decodeDigestStrict(
  raw: string,
  encoding: WebhookEncoding,
  expectedLen: number,
): Uint8Array | undefined {
  if (encoding === "hex") return decodeHexStrict(raw, expectedLen);
  if (encoding === "base64") {
    if (!raw || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return undefined;
    const buf = Buffer.from(raw, "base64");
    if (buf.byteLength !== expectedLen || buf.toString("base64") !== raw) return undefined;
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return undefined;
  const buf = Buffer.from(raw, "base64url");
  if (buf.byteLength !== expectedLen || buf.toString("base64url") !== raw) return undefined;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function parseEpochSeconds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  // Normalize millisecond timestamps (>= 1e11) to seconds for tolerance comparison
  return n >= 100_000_000_000 ? Math.floor(n / 1000) : n;
}

interface ExtractedSignatureData {
  readonly rawTimestamp: string | undefined;
  readonly timestampSec: number | undefined;
  readonly id: string | undefined;
  readonly candidates: readonly string[];
}

function stripKnownPrefix(token: string, algorithm: WebhookAlgorithm): string {
  const t = token.trim();
  const eq = t.indexOf("=");
  if (eq > 0) {
    const head = t.slice(0, eq).toLowerCase();
    if (head === algorithm || head === "v1" || head === "sig") {
      return t.slice(eq + 1);
    }
  }
  return t;
}

function extractStripeHeader(rawHeader: string): ExtractedSignatureData | undefined {
  let rawTs: string | undefined;
  const candidates: string[] = [];
  let start = 0;
  while (start < rawHeader.length) {
    let comma = rawHeader.indexOf(",", start);
    if (comma === -1) comma = rawHeader.length;
    const part = rawHeader.slice(start, comma).trim();
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === "t" && rawTs === undefined) rawTs = v;
      else if (k === "v1" && v) candidates.push(v);
    }
    start = comma + 1;
  }
  if (!rawTs || candidates.length === 0) return undefined;
  const tsSec = parseEpochSeconds(rawTs);
  if (tsSec === undefined) return undefined;
  return { rawTimestamp: rawTs, timestampSec: tsSec, id: undefined, candidates };
}

function extractStandardWebhooks(
  sigHeader: string,
  tsHeader: string | null,
  idHeader: string | null,
): ExtractedSignatureData | undefined {
  if (!tsHeader || !idHeader) return undefined;
  const rawTs = tsHeader.trim();
  const id = idHeader.trim();
  if (!rawTs || !id) return undefined;
  const tsSec = parseEpochSeconds(rawTs);
  if (tsSec === undefined) return undefined;

  const candidates: string[] = [];
  const parts = sigHeader.trim().split(/\s+/);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.startsWith("v1,") && p.length > 3) {
      candidates.push(p.slice(3));
    }
  }
  if (candidates.length === 0) return undefined;
  return { rawTimestamp: rawTs, timestampSec: tsSec, id, candidates };
}

async function readExactRawBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const cl = req.headers.get("content-length");
  if (cl !== null) {
    const len = Number(cl);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Webhook payload exceeds limit of ${maxBytes} bytes.`,
      );
    }
  }
  const stream = req.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new HttpError(
          HttpStatus.CONTENT_TOO_LARGE,
          `Webhook payload exceeds limit of ${maxBytes} bytes.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

class VerifiedWebhookContext implements WebhookContext {
  readonly verified = true as const;
  readonly rawBody: Uint8Array;
  readonly timestamp: number | undefined;
  readonly id: string | undefined;
  readonly signature: string;
  readonly matchedSecretIndex: number;
  #text: string | undefined;
  #hasJson = false;
  #json: unknown;

  constructor(
    rawBody: Uint8Array,
    timestamp: number | undefined,
    id: string | undefined,
    signature: string,
    matchedSecretIndex: number,
  ) {
    this.rawBody = rawBody;
    this.timestamp = timestamp;
    this.id = id;
    this.signature = signature;
    this.matchedSecretIndex = matchedSecretIndex;
  }

  text(): string {
    return (this.#text ??= UTF8_DECODER.decode(this.rawBody));
  }

  json<T = unknown>(): T {
    if (!this.#hasJson) {
      this.#json = JSON.parse(this.text());
      this.#hasJson = true;
    }
    return this.#json as T;
  }
}

function resolveDefaults(
  preset: WebhookPreset,
  options: {
    readonly encoding?: WebhookEncoding;
    readonly signatureHeader?: string;
    readonly timestampHeader?: string | false;
    readonly idHeader?: string | false;
  },
): {
  readonly encoding: WebhookEncoding;
  readonly signatureHeader: string;
  readonly timestampHeader: string | false;
  readonly idHeader: string | false;
} {
  if (preset === "standard") {
    return {
      encoding: options.encoding ?? "base64",
      signatureHeader: (options.signatureHeader ?? "webhook-signature").toLowerCase(),
      timestampHeader:
        options.timestampHeader === undefined
          ? "webhook-timestamp"
          : options.timestampHeader === false
            ? false
            : options.timestampHeader.toLowerCase(),
      idHeader:
        options.idHeader === undefined
          ? "webhook-id"
          : options.idHeader === false
            ? false
            : options.idHeader.toLowerCase(),
    };
  }
  if (preset === "stripe") {
    return {
      encoding: options.encoding ?? "hex",
      signatureHeader: (options.signatureHeader ?? "stripe-signature").toLowerCase(),
      timestampHeader: false,
      idHeader: options.idHeader ? options.idHeader.toLowerCase() : false,
    };
  }
  if (preset === "github") {
    return {
      encoding: options.encoding ?? "hex",
      signatureHeader: (options.signatureHeader ?? "x-hub-signature-256").toLowerCase(),
      timestampHeader: options.timestampHeader ? options.timestampHeader.toLowerCase() : false,
      idHeader:
        options.idHeader === undefined
          ? "x-github-delivery"
          : options.idHeader === false
            ? false
            : options.idHeader.toLowerCase(),
    };
  }
  return {
    encoding: options.encoding ?? "hex",
    signatureHeader: (options.signatureHeader ?? "x-webhook-signature").toLowerCase(),
    timestampHeader:
      options.timestampHeader === undefined
        ? "x-webhook-timestamp"
        : options.timestampHeader === false
          ? false
          : options.timestampHeader.toLowerCase(),
    idHeader:
      options.idHeader === undefined
        ? "x-webhook-id"
        : options.idHeader === false
          ? false
          : options.idHeader.toLowerCase(),
  };
}

/** 读取当前请求上下文上的验签结果（等价于 `ctx.webhook`）。 */
export function getWebhook(ctx: HttpContext): WebhookContext | undefined {
  return ctx.get(WEBHOOK_STATE_KEY);
}

/** 生成与 `webhook()` 中间件各预设完全匹配的签名与请求头（适用于测试夹具与出站 Webhook 投递）。 */
export function signWebhookPayload(input: SignWebhookInput): SignedWebhookResult {
  const preset = input.preset ?? "hmac";
  const algorithm = input.algorithm ?? "sha256";
  const cfg = resolveDefaults(preset, input);
  const keyBytes = normalizeSecretBytes(input.secret, preset);
  const bodyBytes =
    typeof input.payload === "string" ? UTF8_ENCODER.encode(input.payload) : input.payload;
  const ts =
    preset === "github" && cfg.timestampHeader === false
      ? undefined
      : preset === "hmac" && cfg.timestampHeader === false
        ? undefined
        : (input.timestamp ?? Math.floor(Date.now() / 1000));
  const id =
    input.id ??
    (preset === "standard" ? `msg_${crypto.randomUUID().replaceAll("-", "")}` : undefined);

  const hmac = createHmac(algorithm, keyBytes);
  if (preset === "standard") {
    hmac.update(UTF8_ENCODER.encode(`${id}.${ts}.`));
  } else if (preset === "stripe" || (ts !== undefined && cfg.timestampHeader !== false)) {
    hmac.update(UTF8_ENCODER.encode(`${ts}.`));
  }
  hmac.update(bodyBytes);
  const digest = hmac.digest(cfg.encoding);

  const headers: Record<string, string> = {};
  if (preset === "standard") {
    const formatted = `v1,${digest}`;
    headers[cfg.signatureHeader] = formatted;
    if (cfg.timestampHeader) headers[cfg.timestampHeader] = String(ts);
    if (cfg.idHeader && id) headers[cfg.idHeader] = id;
    return { signature: digest, timestamp: ts, id, headers };
  }
  if (preset === "stripe") {
    const formatted = `t=${ts},v1=${digest}`;
    headers[cfg.signatureHeader] = formatted;
    return { signature: digest, timestamp: ts, id, headers };
  }
  if (preset === "github") {
    const formatted = `${algorithm}=${digest}`;
    headers[cfg.signatureHeader] = formatted;
    if (cfg.idHeader && id) headers[cfg.idHeader] = id;
    if (cfg.timestampHeader && ts !== undefined) headers[cfg.timestampHeader] = String(ts);
    return { signature: digest, timestamp: ts, id, headers };
  }
  const formatted = `${algorithm}=${digest}`;
  headers[cfg.signatureHeader] = formatted;
  if (cfg.timestampHeader && ts !== undefined) headers[cfg.timestampHeader] = String(ts);
  if (cfg.idHeader && id) headers[cfg.idHeader] = id;
  return { signature: digest, timestamp: ts, id, headers };
}

/**
 * 使用 `node:crypto` `timingSafeEqual` 对完全一致的原始请求体字节验证入站 Webhook 签名：
 * - 支持多密钥无缝轮换（常量时间遍历候选密钥，无字节级短路时序泄漏）
 * - 强制执行防重放时间戳容忍窗口（默认 ±300 秒）
 * - 通过 `ctx.webhook` 暴露已验签上下文，并通过 `ctx.setRawBody()` 兼容下游 Schema 校验
 */
export function webhook(options: WebhookOptions): HttpMiddleware {
  assertOptionKeys(options);
  const preset = options.preset ?? "hmac";
  if (preset !== "hmac" && preset !== "standard" && preset !== "stripe" && preset !== "github") {
    throw new HttpDefinitionError(
      'webhook preset must be "hmac", "standard", "stripe", or "github".',
    );
  }
  const algorithm = options.algorithm ?? "sha256";
  if (algorithm !== "sha256" && algorithm !== "sha512") {
    throw new HttpDefinitionError('webhook algorithm must be "sha256" or "sha512".');
  }
  const digestByteLength = algorithm === "sha256" ? 32 : 64;
  const cfg = resolveDefaults(preset, options);
  if (cfg.encoding !== "hex" && cfg.encoding !== "base64" && cfg.encoding !== "base64url") {
    throw new HttpDefinitionError('webhook encoding must be "hex", "base64", or "base64url".');
  }

  const rawSecrets: readonly WebhookSecret[] = Array.isArray(options.secret)
    ? options.secret
    : [options.secret as WebhookSecret];
  if (rawSecrets.length === 0) {
    throw new HttpDefinitionError("webhook secret list must contain at least one secret.");
  }
  const secretKeys = rawSecrets.map((s) => normalizeSecretBytes(s, preset));

  const toleranceSec = options.toleranceSec ?? 300;
  if (typeof toleranceSec !== "number" || !Number.isFinite(toleranceSec) || toleranceSec < 0) {
    throw new HttpDefinitionError("webhook toleranceSec must be a non-negative number.");
  }
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("webhook maxBytes must be a positive integer.");
  }
  const nowFn = options.now ?? Date.now;
  if (typeof nowFn !== "function") {
    throw new HttpDefinitionError("webhook now must be a function.");
  }
  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("webhook skip must be a function.");
  }

  return {
    name: "sunx:http-webhook",
    async handle(ctx, next) {
      if (skip?.(ctx)) return next();

      const sigHeader = ctx.headers.get(cfg.signatureHeader);
      if (!sigHeader) {
        throw new UnauthorizedError("Missing webhook signature header.");
      }

      let extracted: ExtractedSignatureData | undefined;
      if (preset === "stripe") {
        extracted = extractStripeHeader(sigHeader);
      } else if (preset === "standard") {
        extracted = extractStandardWebhooks(
          sigHeader,
          cfg.timestampHeader ? ctx.headers.get(cfg.timestampHeader) : null,
          cfg.idHeader ? ctx.headers.get(cfg.idHeader) : null,
        );
      } else {
        let rawTs: string | undefined;
        let tsSec: number | undefined;
        if (cfg.timestampHeader !== false) {
          const tsVal = ctx.headers.get(cfg.timestampHeader);
          if (!tsVal) throw new UnauthorizedError("Missing webhook timestamp header.");
          rawTs = tsVal.trim();
          tsSec = parseEpochSeconds(rawTs);
          if (tsSec === undefined) {
            throw new UnauthorizedError("Invalid webhook timestamp header.");
          }
        }
        const rawId = cfg.idHeader !== false ? ctx.headers.get(cfg.idHeader)?.trim() : undefined;
        const candidates = sigHeader
          .split(",")
          .map((s) => stripKnownPrefix(s, algorithm))
          .filter(Boolean);
        if (candidates.length > 0) {
          extracted = {
            rawTimestamp: rawTs,
            timestampSec: tsSec,
            id: rawId || undefined,
            candidates,
          };
        }
      }

      if (!extracted) {
        throw new UnauthorizedError("Malformed webhook signature or timestamp header.");
      }

      if (extracted.timestampSec !== undefined && toleranceSec > 0) {
        const nowSec = nowFn() / 1000;
        if (Math.abs(nowSec - extracted.timestampSec) > toleranceSec) {
          throw new UnauthorizedError("Webhook timestamp is outside tolerance window.");
        }
      }

      const decodedCandidates: Array<{ readonly text: string; readonly bytes: Uint8Array }> = [];
      for (let i = 0; i < extracted.candidates.length; i++) {
        const text = extracted.candidates[i]!;
        const bytes = decodeDigestStrict(text, cfg.encoding, digestByteLength);
        if (bytes !== undefined) {
          decodedCandidates.push({ text, bytes });
        }
      }
      if (decodedCandidates.length === 0) {
        throw new UnauthorizedError("Invalid webhook signature encoding.");
      }

      const rawBody = await readExactRawBytes(ctx.request, maxBytes);

      const prefixBytes =
        preset === "standard"
          ? UTF8_ENCODER.encode(`${extracted.id}.${extracted.rawTimestamp}.`)
          : extracted.rawTimestamp !== undefined
            ? UTF8_ENCODER.encode(`${extracted.rawTimestamp}.`)
            : undefined;

      let matchedSecretIndex = -1;
      let matchedSignature = "";

      for (let s = 0; s < secretKeys.length; s++) {
        const hmac = createHmac(algorithm, secretKeys[s]!);
        if (prefixBytes !== undefined) hmac.update(prefixBytes);
        hmac.update(rawBody);
        const expected = hmac.digest();

        for (let c = 0; c < decodedCandidates.length; c++) {
          const cand = decodedCandidates[c]!;
          if (timingSafeEqual(expected, cand.bytes) && matchedSecretIndex === -1) {
            matchedSecretIndex = s;
            matchedSignature = cand.text;
          }
        }
      }

      if (matchedSecretIndex === -1) {
        throw new UnauthorizedError("Webhook signature verification failed.");
      }

      const whCtx = new VerifiedWebhookContext(
        rawBody,
        extracted.timestampSec,
        extracted.id,
        matchedSignature,
        matchedSecretIndex,
      );
      ctx.set(WEBHOOK_STATE_KEY, whCtx);
      ctx.setRawBody?.(rawBody);

      return next();
    },
  };
}
