// @sunxjs/transform-ignore
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

interface ParsedBasicAuth {
  readonly valid: boolean;
  readonly username: string;
  readonly password: string;
}

const INVALID_PARSED: ParsedBasicAuth = { valid: false, username: "", password: "" };

/** 零正则解析 RFC 7617 `Authorization: Basic <base64>` 请求头。 */
export function parseBasicHeader(header: string | null, maxHeaderBytes: number): ParsedBasicAuth {
  if (header === null || header.length < 7 || header.length > maxHeaderBytes) {
    return INVALID_PARSED;
  }
  // Case-insensitive "Basic" followed by SP (0x20) or HTAB (0x09)
  const c0 = header.charCodeAt(0) | 0x20;
  const c1 = header.charCodeAt(1) | 0x20;
  const c2 = header.charCodeAt(2) | 0x20;
  const c3 = header.charCodeAt(3) | 0x20;
  const c4 = header.charCodeAt(4) | 0x20;
  const sep = header.charCodeAt(5);
  if (
    c0 !== 98 || // 'b'
    c1 !== 97 || // 'a'
    c2 !== 115 || // 's'
    c3 !== 105 || // 'i'
    c4 !== 99 || // 'c'
    (sep !== 0x20 && sep !== 0x09)
  ) {
    return INVALID_PARSED;
  }

  const token = header.slice(6).trim();
  if (token.length === 0 || token.length % 4 !== 0 || !BASE64_RE.test(token)) {
    return INVALID_PARSED;
  }

  const bytes = Buffer.from(token, "base64");
  let decoded: string;
  try {
    decoded = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return INVALID_PARSED;
  }
  if (decoded.includes("\0")) {
    return INVALID_PARSED;
  }

  const colon = decoded.indexOf(":");
  if (colon === -1) {
    return { valid: false, username: decoded, password: "" };
  }
  return {
    valid: true,
    username: decoded.slice(0, colon),
    password: decoded.slice(colon + 1),
  };
}
