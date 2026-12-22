// @sunxjs/transform-ignore
import { HttpError, HttpStatus } from "@sunxjs/http";
import type { WebhookContext } from "./types.ts";
import { UTF8_DECODER } from "./encoding.ts";

export async function readExactRawBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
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

export class VerifiedWebhookContext implements WebhookContext {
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
