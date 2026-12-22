// @sunxjs/transform-ignore
let cachedTse: ((a: Uint8Array, b: Uint8Array) => boolean) | undefined;
function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  cachedTse ??= (require("node:crypto") as typeof import("node:crypto")).timingSafeEqual;
  return cachedTse(a, b);
}

const cookieMac = (name: string, value: string, secret: string): Uint8Array =>
  new Bun.CryptoHasher("sha256", secret).update(name).update("=").update(value).digest();

function decodeMac(input: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return undefined;
  const buf = Buffer.from(input, "base64url");
  return buf.length === 32 && buf.toString("base64url") === input ? buf : undefined;
}

export function signCookie(name: string, value: string, secret: string): string {
  const mac = Buffer.from(cookieMac(name, value, secret)).toString("base64url");
  return `s:${value}.${mac}`;
}

export function verifyCookie(
  name: string,
  raw: string | undefined,
  secrets: readonly string[],
): string | undefined {
  if (raw === undefined || !raw.startsWith("s:")) return undefined;
  const dot = raw.lastIndexOf(".");
  if (dot < 2) return undefined;
  const value = raw.slice(2, dot);
  const mac = decodeMac(raw.slice(dot + 1));
  if (!mac) return undefined;
  for (const key of secrets) if (safeEqual(cookieMac(name, value, key), mac)) return value;
  return undefined;
}
