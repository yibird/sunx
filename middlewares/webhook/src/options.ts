// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";
import type { WebhookPreset, WebhookEncoding } from "./types.ts";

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
  "replayProtection",
  "replayMaxEntries",
] as const;

export function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("webhook options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`webhook: unknown option "${key}".`);
    }
  }
}

export function resolveDefaults(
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
