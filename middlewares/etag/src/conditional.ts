// @sunxjs/transform-ignore
const PRESERVED_304 = [
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
] as const;

export async function scanBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onChunk: (chunk: Uint8Array) => void,
): Promise<number> {
  const reader = body?.getReader();
  if (!reader) return -1;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return -2;
      }
      onChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
}

const stripWeak = (t: string): string => {
  const s = t.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
};

export function matchesINM(header: string | null, tag: string): boolean {
  if (!header) return false;
  const t = header.trim();
  if (t === "*") return true;
  const target = stripWeak(tag);
  return t.split(",").some((p) => stripWeak(p) === target);
}

export function notModified(src: Response, tag: string): Response {
  const headers = new Headers();
  for (const k of PRESERVED_304) {
    const v = src.headers.get(k);
    if (v !== null) headers.set(k, v);
  }
  headers.set("etag", tag);
  for (const c of src.headers.getSetCookie()) headers.append("set-cookie", c);
  return new Response(null, { status: 304, headers });
}
