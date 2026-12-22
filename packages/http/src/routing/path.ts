// @sunxjs/transform-ignore

export function normalizePrefix(prefix: string): string {
  if (!prefix || prefix === "/") return "/";
  const s = (prefix.startsWith("/") ? prefix : `/${prefix}`).replace(/\/{2,}/g, "/");
  return s.length > 1 ? s.replace(/\/+$/, "") : "/";
}

export function joinRoutePath(prefix: string, path: string): string {
  const norm = normalizePrefix(prefix);
  const left = norm === "/" ? "" : norm;
  const right = !path || path === "/" ? "" : path.startsWith("/") ? path : `/${path}`;
  const s = (`${left}${right}` || "/").replace(/\/{2,}/g, "/");
  return s.length > 1 ? s.replace(/\/+$/, "") : "/";
}

const CANON_URL = new URL("http://localhost");

/**
 * Canonicalizes a route path identically to WHATWG `URL.pathname`, bypassing C++ `URL` parsing
 * when the path already consists solely of safe non-dot ASCII route characters.
 */
export function canonicalRoutePath(p: string): string {
  const len = p.length;
  if (len > 0 && p.charCodeAt(0) === 47) {
    let fast = true;
    for (let i = 1; i < len; i++) {
      const c = p.charCodeAt(i);
      const ok =
        (c >= 97 && c <= 122) ||
        (c >= 65 && c <= 90) ||
        (c >= 47 && c <= 58) ||
        c === 45 ||
        c === 95 ||
        c === 42 ||
        c === 64;
      if (!ok) {
        fast = false;
        break;
      }
    }
    if (fast) return p;
  }
  CANON_URL.pathname = p;
  return CANON_URL.pathname;
}
