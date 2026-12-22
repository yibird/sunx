// @sunxjs/transform-ignore
const MSGPACK_TYPES = new Set([
  "application/msgpack",
  "application/x-msgpack",
  "application/vnd.msgpack",
]);

export function isMsgpackMediaType(raw: string | null): boolean {
  if (raw === null || !raw.includes("msgpack")) return false;
  const semi = raw.indexOf(";");
  const media = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  return MSGPACK_TYPES.has(media);
}

function parseQ(params: string): number {
  let pos = 0;
  while (pos < params.length) {
    let semi = params.indexOf(";", pos);
    if (semi === -1) semi = params.length;
    const part = params.slice(pos, semi).trim();
    if (part.startsWith("q=") || part.startsWith("Q=")) {
      const q = Number(part.slice(2).trim());
      return Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0;
    }
    pos = semi + 1;
  }
  return 1;
}

export function prefersMsgpack(accept: string | null): boolean {
  if (accept === null || !accept.includes("msgpack")) return false;
  let msgpackQ = -1;
  let jsonQ = -1;
  let start = 0;
  while (start < accept.length) {
    let comma = accept.indexOf(",", start);
    if (comma === -1) comma = accept.length;
    const item = accept.slice(start, comma).trim();
    if (item) {
      const semi = item.indexOf(";");
      const media = (semi === -1 ? item : item.slice(0, semi)).trim().toLowerCase();
      const q = semi === -1 ? 1 : parseQ(item.slice(semi + 1));
      if (MSGPACK_TYPES.has(media)) {
        if (q > msgpackQ) msgpackQ = q;
      } else if (media === "application/json") {
        if (q > jsonQ) jsonQ = q;
      }
    }
    start = comma + 1;
  }
  return msgpackQ > 0 && msgpackQ >= jsonQ;
}

export function isJsonContentType(raw: string | null): boolean {
  if (raw === null) return false;
  if (raw.startsWith("application/json")) return true;
  const semi = raw.indexOf(";");
  const media = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  return media === "application/json" || media.endsWith("+json");
}

export function appendVaryAccept(headers: Headers): void {
  const cur = headers.get("vary");
  if (!cur) {
    headers.set("vary", "Accept");
    return;
  }
  if (cur.trim() === "*") return;
  let start = 0;
  while (start < cur.length) {
    let comma = cur.indexOf(",", start);
    if (comma === -1) comma = cur.length;
    if (cur.slice(start, comma).trim().toLowerCase() === "accept") return;
    start = comma + 1;
  }
  headers.set("vary", `${cur}, Accept`);
}
