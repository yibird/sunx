// @sunxjs/transform-ignore
import { HttpError, HttpStatus } from "@sunxjs/http";
import { encodeMsgpack } from "../codec.ts";
import { isJsonContentType, appendVaryAccept } from "./negotiation.ts";

export async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const cl = req.headers.get("content-length");
  if (cl !== null) {
    const len = Number(cl);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `MessagePack payload exceeds limit of ${maxBytes} bytes.`,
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
          `MessagePack payload exceeds limit of ${maxBytes} bytes.`,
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

export async function transcodeJsonToMsgpack(
  res: Response,
  method: string,
  outContentType: string,
): Promise<Response> {
  if (
    res.status === 204 ||
    res.status === 304 ||
    res.headers.has("content-encoding") ||
    !isJsonContentType(res.headers.get("content-type"))
  ) {
    return res;
  }

  const headers = new Headers(res.headers);
  appendVaryAccept(headers);

  if (method === "HEAD" || res.body === null) {
    headers.set("content-type", outContentType);
    headers.delete("content-length");
    return new Response(null, { status: res.status, statusText: res.statusText, headers });
  }

  const rawText = await res.text();
  if (!rawText.trim()) return res;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return new Response(rawText, { status: res.status, statusText: res.statusText, headers });
  }
  const encoded = encodeMsgpack(parsed);
  headers.set("content-type", outContentType);
  headers.set("content-length", String(encoded.byteLength));
  // ETag computed over JSON bytes would mismatch MessagePack bytes
  headers.delete("etag");
  return new Response(encoded as Uint8Array<ArrayBuffer>, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
