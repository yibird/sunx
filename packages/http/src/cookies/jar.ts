// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import {
  assertCookieOptions,
  normalizeCookieSecrets,
  type CookieOptions,
  type CookieSecret,
} from "./options.ts";
import { signCookie, verifyCookie } from "./signing.ts";

// Scan once for a single name or populate a map in wire order. Ignore later duplicates.
function readCookies(header: string, target: string | Map<string, string>): string | undefined {
  let pos = 0;
  while (pos < header.length) {
    const equal = header.indexOf("=", pos);
    if (equal < 0) break;
    // Skip invalid segments without repeatedly searching the remaining header for '='.
    const name = header.slice(header.lastIndexOf(";", equal) + 1, equal).trim();
    const semi = header.indexOf(";", equal + 1);
    const end = semi < 0 ? header.length : semi;
    pos = end + 1;
    if (!name || (typeof target === "string" ? name !== target : target.has(name))) continue;
    let value = header.slice(equal + 1, end).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    if (value.includes("%")) {
      try {
        value = decodeURIComponent(value);
      } catch {
        // Preserve malformed escapes verbatim.
      }
    }
    if (typeof target === "string") return value;
    target.set(name, value);
  }
  return undefined;
}

const pendingKey = (name: string, o: CookieOptions) =>
  `${name}\0${o.path ?? ""}\0${o.domain ?? ""}`;

export class CookieJar {
  readonly #request: BunRequest;
  // Snapshot on first access, even on a miss. Promote to a map on enumeration or a second name.
  #incoming: string | Map<string, string> | undefined;
  #firstName: string | undefined;
  #firstValue: string | undefined;
  #pending: Map<string, string> | undefined;

  constructor(request: BunRequest) {
    this.#request = request;
  }
  #read(): Map<string, string> {
    const incoming = this.#incoming;
    if (incoming instanceof Map) return incoming;
    const parsed = new Map<string, string>();
    readCookies(incoming ?? this.#request.headers.get("cookie") ?? "", parsed);
    this.#firstName = this.#firstValue = undefined;
    return (this.#incoming = parsed);
  }
  get(name: string): string | undefined {
    const incoming = this.#incoming;
    if (incoming === undefined) {
      const header = (this.#incoming = this.#request.headers.get("cookie") ?? "");
      this.#firstName = name;
      return (this.#firstValue = readCookies(header, name));
    }
    if (incoming instanceof Map) return incoming.get(name);
    if (incoming === "" || name === this.#firstName) return this.#firstValue;
    return this.#read().get(name);
  }
  has(name: string): boolean {
    return this.get(name) !== undefined;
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
