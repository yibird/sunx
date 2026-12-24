// @sunxjs/transform-ignore
let cachedTse: ((a: Uint8Array, b: Uint8Array) => boolean) | undefined;
function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  cachedTse ??= (require("node:crypto") as typeof import("node:crypto")).timingSafeEqual;
  return cachedTse(a, b);
}

const verifyMacScratch = new Uint8Array(32);

function decodeMac(input: string): Uint8Array | undefined {
  if (input.length !== 43) return undefined;
  try {
    return Uint8Array.fromBase64(`${input}=`, {
      alphabet: "base64url",
      lastChunkHandling: "strict",
    });
  } catch {
    return undefined;
  }
}

export function signCookie(name: string, value: string, secret: string): string {
  const mac = new Bun.CryptoHasher("sha256", secret)
    .update(name)
    .update("=")
    .update(value)
    .digest("base64url");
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
  for (const key of secrets) {
    new Bun.CryptoHasher("sha256", key)
      .update(name)
      .update("=")
      .update(value)
      .digest(verifyMacScratch);
    if (safeEqual(verifyMacScratch, mac)) return value;
  }
  return undefined;
}
