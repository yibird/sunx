// @sunxjs/transform-ignore
import type { CompressionEncoding } from "./options.ts";

const COMPRESSIBLE_EXACT = new Set([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/xml",
  "application/xhtml+xml",
  "application/wasm",
  "application/manifest+json",
  "application/graphql-response+json",
  "application/ld+json",
  "application/ndjson",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "image/svg+xml",
]);

export function defaultCompressFilter(contentType: string): boolean {
  if (!contentType) return false;
  const semi = contentType.indexOf(";");
  const media = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  if (!media || media === "text/event-stream") return false;
  if (media.startsWith("text/")) return true;
  if (COMPRESSIBLE_EXACT.has(media)) return true;
  return (
    media.endsWith("+json") ||
    media.endsWith("+xml") ||
    media.endsWith("+text") ||
    media.endsWith("+yaml")
  );
}

function parseQ(params: string): number {
  let pos = 0;
  while (pos < params.length) {
    let semi = params.indexOf(";", pos);
    if (semi === -1) semi = params.length;
    const part = params.slice(pos, semi).trim();
    if (part.startsWith("q=") || part.startsWith("Q=")) {
      const q = Number(part.slice(2).trim());
      return Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0;
    }
    pos = semi + 1;
  }
  return 1;
}

/** 按 RFC 9110 §12.5.3 解析 `Accept-Encoding` 并结合服务端优先级选出最佳编码（热路径零正则）。 */
export function negotiateEncoding(
  header: string | null,
  supported: readonly CompressionEncoding[],
): CompressionEncoding | undefined {
  if (!header) return undefined;
  let qZstd = -1;
  let qBr = -1;
  let qGzip = -1;
  let qDeflate = -1;
  let qWildcard = -1;

  let start = 0;
  while (start < header.length) {
    let comma = header.indexOf(",", start);
    if (comma === -1) comma = header.length;
    const item = header.slice(start, comma).trim();
    if (item) {
      const semi = item.indexOf(";");
      const name = (semi === -1 ? item : item.slice(0, semi)).trim().toLowerCase();
      const q = semi === -1 ? 1 : parseQ(item.slice(semi + 1));
      if (name === "zstd") {
        if (q > qZstd) qZstd = q;
      } else if (name === "br") {
        if (q > qBr) qBr = q;
      } else if (name === "gzip" || name === "x-gzip") {
        if (q > qGzip) qGzip = q;
      } else if (name === "deflate") {
        if (q > qDeflate) qDeflate = q;
      } else if (name === "*") {
        if (q > qWildcard) qWildcard = q;
      }
    }
    start = comma + 1;
  }

  let best: CompressionEncoding | undefined;
  let bestQ = 0;
  for (let i = 0; i < supported.length; i++) {
    const enc = supported[i]!;
    const explicit =
      enc === "zstd" ? qZstd : enc === "br" ? qBr : enc === "gzip" ? qGzip : qDeflate;
    const effective = explicit >= 0 ? explicit : qWildcard >= 0 ? qWildcard : 0;
    if (effective > bestQ) {
      bestQ = effective;
      best = enc;
    }
  }
  return best;
}
