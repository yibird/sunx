// @sunxjs/transform-ignore
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createStateKey,
  defineContextProperty,
  HttpDefinitionError,
  UnauthorizedError,
  type HttpContext,
  type HttpMiddleware,
} from "@sunxjs/http";
import type { WebhookSecret, WebhookContext, WebhookOptions } from "./src/types.ts";
import { UTF8_ENCODER, normalizeSecretBytes, decodeDigestStrict } from "./src/encoding.ts";
import { assertOptionKeys, resolveDefaults } from "./src/options.ts";
import {
  parseEpochSeconds,
  type ExtractedSignatureData,
  stripKnownPrefix,
  extractStripeHeader,
  extractStandardWebhooks,
} from "./src/signatures.ts";
import { readExactRawBytes, VerifiedWebhookContext } from "./src/body.ts";

export type {
  WebhookSecret,
  WebhookPreset,
  WebhookAlgorithm,
  WebhookEncoding,
  WebhookContext,
  WebhookOptions,
  SignWebhookInput,
  SignedWebhookResult,
} from "./src/types.ts";
export { signWebhookPayload } from "./src/signing.ts";

declare module "@sunxjs/http" {
  interface HttpContext {
    /** 由 `@sunxjs/http-webhook` 验签通过后注入的 Webhook 元信息与原始字节负载。 */
    readonly webhook?: WebhookContext;
  }
}

const WEBHOOK_STATE_KEY = createStateKey<WebhookContext>("sunx.http.webhook");
defineContextProperty("webhook", WEBHOOK_STATE_KEY);

/** 读取当前请求上下文上的验签结果（等价于 `ctx.webhook`）。 */
export function getWebhook(ctx: HttpContext): WebhookContext | undefined {
  return ctx.get(WEBHOOK_STATE_KEY);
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
