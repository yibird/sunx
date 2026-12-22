// @sunxjs/transform-ignore
import type { HttpContext } from "@sunxjs/http";

function extractUrlPathAndQuery(rawUrl: string): string {
  const scheme = rawUrl.indexOf("://");
  if (scheme === -1) return rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
  const slash = rawUrl.indexOf("/", scheme + 3);
  return slash === -1 ? "/" : rawUrl.slice(slash);
}

export function buildDefaultKey(ctx: HttpContext, varyHeaders: readonly string[]): string {
  const base = extractUrlPathAndQuery(ctx.request.url);
  if (varyHeaders.length === 0) return base;
  let key = base;
  for (let i = 0; i < varyHeaders.length; i++) {
    const h = varyHeaders[i]!;
    key += `\0${h}=${ctx.headers.get(h) ?? ""}`;
  }
  return key;
}
