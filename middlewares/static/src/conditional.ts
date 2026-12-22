// @sunxjs/transform-ignore
const stripWeak = (t: string): string => {
  const s = t.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
};

export function matchesINM(header: string, tag: string): boolean {
  const t = header.trim();
  if (t === "*") return true;
  const target = stripWeak(tag);
  let start = 0;
  while (start < t.length) {
    let comma = t.indexOf(",", start);
    if (comma === -1) comma = t.length;
    if (stripWeak(t.slice(start, comma)) === target) return true;
    start = comma + 1;
  }
  return false;
}

type RangeParseResult =
  | { readonly kind: "ignore" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly start: number; readonly end: number };

export function parseSingleByteRange(raw: string, size: number): RangeParseResult {
  if (!raw.startsWith("bytes=")) return { kind: "ignore" };
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(",")) return { kind: "ignore" };
  const dash = spec.indexOf("-");
  if (dash === -1) return { kind: "invalid" };
  if (size === 0) return { kind: "invalid" };

  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();
  if (!left && !right) return { kind: "invalid" };

  if (!left) {
    if (!/^\d+$/.test(right)) return { kind: "invalid" };
    const suffix = Number(right);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    const start = suffix >= size ? 0 : size - suffix;
    return { kind: "ok", start, end: size - 1 };
  }

  if (!/^\d+$/.test(left)) return { kind: "invalid" };
  const start = Number(left);
  if (!Number.isSafeInteger(start) || start >= size) return { kind: "invalid" };
  if (!right) return { kind: "ok", start, end: size - 1 };

  if (!/^\d+$/.test(right)) return { kind: "invalid" };
  const parsedEnd = Number(right);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { kind: "invalid" };
  return { kind: "ok", start, end: parsedEnd >= size ? size - 1 : parsedEnd };
}

export function ifRangeAllows(
  ifRange: string,
  tag: string | undefined,
  mtimeUtc: string | undefined,
  mtimeSec: number,
): boolean {
  const trimmed = ifRange.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    // RFC 9110 §13.1.5: If-Range requires strong ETag comparison
    if (!tag || trimmed.startsWith("W/") || trimmed.startsWith("w/") || tag.startsWith("W/")) {
      return false;
    }
    return trimmed === tag;
  }
  if (!mtimeUtc) return false;
  if (trimmed === mtimeUtc) return true;
  const parsed = Date.parse(trimmed);
  return !Number.isNaN(parsed) && Math.floor(parsed / 1000) === mtimeSec;
}
