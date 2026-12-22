// @sunxjs/transform-ignore
export function appendVaryAcceptEncoding(headers: Headers): void {
  const cur = headers.get("vary");
  if (!cur) {
    headers.set("vary", "Accept-Encoding");
    return;
  }
  if (cur.trim() === "*") return;
  let start = 0;
  while (start < cur.length) {
    let comma = cur.indexOf(",", start);
    if (comma === -1) comma = cur.length;
    if (cur.slice(start, comma).trim().toLowerCase() === "accept-encoding") return;
    start = comma + 1;
  }
  headers.set("vary", `${cur}, Accept-Encoding`);
}

export function mutateVaryOnly(res: Response): Response {
  try {
    appendVaryAcceptEncoding(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    appendVaryAcceptEncoding(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export function hasNoTransform(cc: string | null): boolean {
  if (!cc || !cc.toLowerCase().includes("no-transform")) return false;
  let start = 0;
  while (start < cc.length) {
    let comma = cc.indexOf(",", start);
    if (comma === -1) comma = cc.length;
    if (cc.slice(start, comma).trim().toLowerCase() === "no-transform") return true;
    start = comma + 1;
  }
  return false;
}

export function weakenEtag(headers: Headers): void {
  const tag = headers.get("etag");
  if (tag && !tag.startsWith("W/") && !tag.startsWith("w/")) {
    headers.set("etag", `W/${tag}`);
  }
}
