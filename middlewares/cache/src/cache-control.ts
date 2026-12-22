// @sunxjs/transform-ignore
interface ParsedCacheControl {
  readonly noStore: boolean;
  readonly isPrivate: boolean;
  readonly noCache: boolean;
  readonly maxAgeMs: number | undefined;
  readonly sMaxAgeMs: number | undefined;
  readonly swrMs: number | undefined;
}

export function parseCacheControl(header: string | null): ParsedCacheControl {
  if (!header) {
    return {
      noStore: false,
      isPrivate: false,
      noCache: false,
      maxAgeMs: undefined,
      sMaxAgeMs: undefined,
      swrMs: undefined,
    };
  }
  let noStore = false;
  let isPrivate = false;
  let noCache = false;
  let maxAgeMs: number | undefined;
  let sMaxAgeMs: number | undefined;
  let swrMs: number | undefined;

  let start = 0;
  while (start < header.length) {
    let comma = header.indexOf(",", start);
    if (comma === -1) comma = header.length;
    const token = header.slice(start, comma).trim();
    if (token) {
      const eq = token.indexOf("=");
      const dir = (eq === -1 ? token : token.slice(0, eq)).trim().toLowerCase();
      const rawVal =
        eq === -1
          ? ""
          : token
              .slice(eq + 1)
              .trim()
              .replace(/^"|"$/g, "");
      if (dir === "no-store") noStore = true;
      else if (dir === "private") isPrivate = true;
      else if (dir === "no-cache") noCache = true;
      else if (dir === "max-age" && /^\d+$/.test(rawVal)) maxAgeMs = Number(rawVal) * 1_000;
      else if (dir === "s-maxage" && /^\d+$/.test(rawVal)) sMaxAgeMs = Number(rawVal) * 1_000;
      else if (dir === "stale-while-revalidate" && /^\d+$/.test(rawVal)) {
        swrMs = Number(rawVal) * 1_000;
      }
    }
    start = comma + 1;
  }
  return { noStore, isPrivate, noCache, maxAgeMs, sMaxAgeMs, swrMs };
}
