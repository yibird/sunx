// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import {
  assertCookieOptions,
  normalizeCookieSecrets,
  type CookieOptions,
  type CookieSecret,
} from "./options.ts";
import { signCookie, verifyCookie } from "./signing.ts";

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
    assertCookieOptions(name, options);
    (this.#pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, value, options).serialize(),
    );
    return this;
  }
  setSigned(name: string, value: string, secret: CookieSecret, options: CookieOptions = {}): this {
    const keys = normalizeCookieSecrets(secret);
    return this.set(name, signCookie(name, value, keys[0]!), options);
  }
  getSigned(name: string, secret: CookieSecret): string | undefined {
    const keys = normalizeCookieSecrets(secret);
    return verifyCookie(name, this.get(name), keys);
  }
  delete(name: string, options: CookieOptions = {}): this {
    assertCookieOptions(name, options);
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
