// @sunxjs/transform-ignore
export function mutateHeaders(res: Response, apply: (h: Headers) => void): Response {
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function asciiTokenEqualsIgnoreCase(
  src: string,
  start: number,
  end: number,
  lower: string,
): boolean {
  if (end - start !== lower.length) return false;
  for (let i = 0; i < lower.length; i++) {
    let c = src.charCodeAt(start + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lower.charCodeAt(i)) return false;
  }
  return true;
}

export function appendVary(headers: Headers, field: string, lowerField: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", field);
    return;
  }
  const len = existing.length;
  let pos = 0;
  while (pos < len) {
    let comma = existing.indexOf(",", pos);
    if (comma === -1) comma = len;
    let s = pos;
    let e = comma;
    while (s < e && existing.charCodeAt(s) <= 32) s++;
    while (e > s && existing.charCodeAt(e - 1) <= 32) e--;
    if (e - s === 1 && existing.charCodeAt(s) === 42) return;
    if (asciiTokenEqualsIgnoreCase(existing, s, e, lowerField)) return;
    pos = comma + 1;
  }
  headers.set("vary", `${existing}, ${field}`);
}
