// @sunxjs/transform-ignore
/** RFC 9110 §7.6.1 / RFC 7230 §6.1 hop-by-hop headers that MUST NOT be forwarded by proxies. */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

/**
 * Clones `source` headers while stripping all RFC 9110 §7.6.1 hop-by-hop headers AND any header
 * field names dynamically nominated inside `Connection`.
 */
export function cloneFilteredHeaders(source: Headers, dropHost: boolean): Headers {
  let nominated: Set<string> | undefined;
  const conn = source.get("connection");
  if (conn) {
    let start = 0;
    while (start < conn.length) {
      let comma = conn.indexOf(",", start);
      if (comma === -1) comma = conn.length;
      const token = conn.slice(start, comma).trim().toLowerCase();
      if (token) (nominated ??= new Set()).add(token);
      start = comma + 1;
    }
  }

  const out = new Headers();
  source.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (dropHost && lower === "host") return;
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    if (nominated?.has(lower)) return;
    out.append(key, value);
  });

  if (typeof source.getSetCookie === "function") {
    const setCookies = source.getSetCookie();
    if (setCookies.length > 0) {
      out.delete("set-cookie");
      for (let i = 0; i < setCookies.length; i++) {
        out.append("set-cookie", setCookies[i]!);
      }
    }
  }
  return out;
}

export function applyHeaderMutations(
  headers: Headers,
  mutations: Readonly<Record<string, string | null>>,
): void {
  const keys = Object.keys(mutations);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    const v = mutations[k];
    if (v === null) headers.delete(k);
    else if (v !== undefined) headers.set(k, v);
  }
}
