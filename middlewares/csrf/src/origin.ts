// @sunxjs/transform-ignore
export function matchPatterns(val: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const p of patterns) {
    if (typeof p === "string") {
      if (val === p) return true;
    } else if (p instanceof RegExp) {
      p.lastIndex = 0;
      if (p.test(val)) return true;
    }
  }
  return false;
}

export const parseOrigin = (raw: string | null): string | undefined => {
  if (!raw || raw === "null") return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
};

export const extractOrigin = (url: string, hostHeader?: string | null): string | undefined => {
  const scheme = url.indexOf("://");
  if (scheme <= 0) return undefined;
  const proto = url.slice(0, scheme).toLowerCase();
  let authority: string;
  if (hostHeader) {
    authority = hostHeader.trim().toLowerCase();
  } else {
    const start = scheme + 3;
    let end = start;
    for (; end < url.length; end++) {
      const c = url.charCodeAt(end);
      if (c === 47 || c === 63 || c === 35) break;
    }
    if (end === start) return undefined;
    authority = url.slice(start, end).toLowerCase();
  }
  if (!authority) return undefined;
  if (proto === "http" && authority.endsWith(":80")) authority = authority.slice(0, -3);
  else if (proto === "https" && authority.endsWith(":443")) authority = authority.slice(0, -4);
  return `${proto}://${authority}`;
};
