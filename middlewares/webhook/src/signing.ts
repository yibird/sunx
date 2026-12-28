// @sunxjs/transform-ignore
import { createHmac } from "node:crypto";
import type { SignWebhookInput, SignedWebhookResult } from "./types.ts";
import { UTF8_ENCODER, normalizeSecretBytes } from "./encoding.ts";
import { resolveDefaults } from "./options.ts";

/** 生成与 `webhook()` 中间件各预设完全匹配的签名与请求头（适用于测试夹具与出站 Webhook 投递）。 */
export function signWebhookPayload(input: SignWebhookInput): SignedWebhookResult {
  if (!input || typeof input !== "object") {
    throw new TypeError("signWebhookPayload() expects an input object.");
  }
  if (typeof input.payload !== "string" && !(input.payload instanceof Uint8Array)) {
    if ("body" in input && (input as { body?: unknown }).body !== undefined) {
      throw new TypeError(
        'signWebhookPayload() requires "payload" (string | Uint8Array). Received "body" — did you mean "payload"?',
      );
    }
    throw new TypeError('signWebhookPayload() requires "payload" to be a string or Uint8Array.');
  }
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
