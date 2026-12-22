// @sunxjs/transform-ignore
function stripWeakPrefix(tag: string): string {
  const s = tag.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
}

export function matchesIfNoneMatch(inmHeader: string | null, etag: string): boolean {
  if (!inmHeader) return false;
  const trimmed = inmHeader.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const target = stripWeakPrefix(etag);
  let start = 0;
  while (start < trimmed.length) {
    let comma = trimmed.indexOf(",", start);
    if (comma === -1) comma = trimmed.length;
    if (stripWeakPrefix(trimmed.slice(start, comma)) === target) return true;
    start = comma + 1;
  }
  return false;
}

export function computeWeakEtag(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  const digest = Buffer.from(hasher.digest()).toString("base64url").slice(0, 27);
  return `W/"${bytes.byteLength.toString(16)}-${digest}"`;
}
