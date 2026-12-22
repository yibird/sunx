// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import { HttpDefinitionError } from "./errors.ts";

export type CookieOptions = Omit<Bun.CookieInit, "name" | "value">;
export type CookieSecret = string | readonly string[];

let cachedTse: ((a: Uint8Array, b: Uint8Array) => boolean) | undefined;
function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  cachedTse ??= (require("node:crypto") as typeof import("node:crypto")).timingSafeEqual;
  return cachedTse(a, b);
}

function parseRequestCookies(request: BunRequest): Map<string, string> {
  const parsed = new Map<string, string>();
  const header = request.headers.get("cookie");
  if (!header) return parsed;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (!name || parsed.has(name)) continue;
    let val = part.slice(idx + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    try {
      parsed.set(name, decodeURIComponent(val));
    } catch {
      parsed.set(name, val);
    }
  }
  return parsed;
}

function assertBrowserAccepted(name: string, o: CookieOptions): void {
  const bad =
    (name.startsWith("__Secure-") && o.secure !== true) ||
    (name.startsWith("__Host-") &&
      (o.secure !== true || (o.path !== undefined && o.path !== "/") || o.domain !== undefined)) ||
    (o.sameSite === "none" && o.secure !== true);
  if (bad) {
    throw new HttpDefinitionError(
      `Cookie "${name}" would be rejected by browsers: secure/sameSite/path/domain attributes are invalid.`,
    );
  }
}

function normalizeSecrets(secret: CookieSecret): readonly string[] {
  const list = typeof secret === "string" ? [secret] : secret;
  if (!Array.isArray(list) || list.length === 0) {
    throw new HttpDefinitionError(
      "Cookie signing secret must be a non-empty string or non-empty string array.",
    );
  }
  for (const key of list) {
    if (typeof key !== "string" || key.length === 0) {
      throw new HttpDefinitionError("Cookie signing secret must not contain empty keys.");
    }
  }
  return list;
}

const cookieMac = (name: string, value: string, secret: string): Uint8Array =>
  new Bun.CryptoHasher("sha256", secret).update(name).update("=").update(value).digest();

function decodeMac(input: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return undefined;
  const buf = Buffer.from(input, "base64url");
  return buf.length === 32 && buf.toString("base64url") === input ? buf : undefined;
}

const pendingKey = (name: string, o: CookieOptions) =>
  `${name}\0${o.path ?? ""}\0${o.domain ?? ""}`;

export class CookieJar {
  readonly #request: BunRequest;
  #incoming: Map<string, string> | undefined;
  #pending: Map<string, string> | undefined;

  constructor(request: BunRequest) {
    this.#request = request;
  }
  #read() {
    return (this.#incoming ??= parseRequestCookies(this.#request));
  }
  get(name: string): string | undefined {
    return this.#read().get(name);
  }
  has(name: string): boolean {
    return this.#read().has(name);
  }
  entries(): IterableIterator<[string, string]> {
    return this.#read().entries();
  }
  getAll(): Readonly<Record<string, string>> {
    const out = Object.create(null) as Record<string, string>;
    for (const [k, v] of this.#read()) out[k] = v;
    return Object.freeze(out);
  }
  set(name: string, value: string, options: CookieOptions = {}): this {
    assertBrowserAccepted(name, options);
    (this.#pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, value, options).serialize(),
    );
    return this;
  }
  setSigned(name: string, value: string, secret: CookieSecret, options: CookieOptions = {}): this {
    const mac = Buffer.from(cookieMac(name, value, normalizeSecrets(secret)[0]!)).toString(
      "base64url",
    );
    return this.set(name, `s:${value}.${mac}`, options);
  }
  getSigned(name: string, secret: CookieSecret): string | undefined {
    const secrets = normalizeSecrets(secret);
    const raw = this.get(name);
    if (raw === undefined || !raw.startsWith("s:")) return undefined;
    const dot = raw.lastIndexOf(".");
    if (dot < 2) return undefined;
    const value = raw.slice(2, dot);
    const mac = decodeMac(raw.slice(dot + 1));
    if (!mac) return undefined;
    for (const key of secrets) if (safeEqual(cookieMac(name, value, key), mac)) return value;
    return undefined;
  }
  delete(name: string, options: CookieOptions = {}): this {
    assertBrowserAccepted(name, options);
    (this.#pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, "", { ...options, maxAge: 0, expires: new Date(0) }).serialize(),
    );
    return this;
  }
  get hasPending(): boolean {
    return (this.#pending?.size ?? 0) > 0;
  }
  apply(response: Response): Response {
    if (!this.#pending?.size) return response;
    try {
      for (const c of this.#pending.values()) response.headers.append("set-cookie", c);
      return response;
    } catch {
      const headers = new Headers(response.headers);
      for (const c of this.#pending.values()) headers.append("set-cookie", c);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  }
}
