// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import {
  assertCookieOptions,
  normalizeCookieSecrets,
  type CookieOptions,
  type CookieSecret,
} from "./options.ts";
import { signCookie, verifyCookie } from "./signing.ts";
import { isMap, isString } from "@sunxjs/core/internal";

const EPOCH = new Date(0);

function decodeValue(header: string, start: number, end: number): string {
  let value = header.slice(start, end).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value.includes("%")) {
    try {
      return decodeURIComponent(value);
    } catch {
      // Preserve malformed escapes verbatim.
    }
  }
  return value;
}

// Match complete names only. Values may contain '=' or the name of another cookie.
function findCookie(header: string, name: string): string | undefined {
  if (
    !header ||
    !name ||
    name.length > header.length ||
    name.includes("=") ||
    name.includes(";") ||
    name.trim() !== name
  )
    return;
  if (header.charCodeAt(name.length) === 61 && header.startsWith(name)) {
    const semi = header.indexOf(";", name.length + 1);
    return decodeValue(header, name.length + 1, semi < 0 ? header.length : semi);
  }
  for (let i = header.indexOf(name); i >= 0; i = header.indexOf(name, i + name.length)) {
    let left = i - 1;
    while (left >= 0 && header.charCodeAt(left) === 32) left--;
    if (left >= 0 && header.charCodeAt(left) !== 59) {
      while (left >= 0 && /\s/.test(header[left]!)) left--;
      if (left >= 0 && header.charCodeAt(left) !== 59) continue;
    }
    let eq = i + name.length;
    if (header.charCodeAt(eq) !== 61) {
      while (eq < header.length && /\s/.test(header[eq]!)) eq++;
      if (header.charCodeAt(eq) !== 61) continue;
    }
    const semi = header.indexOf(";", eq + 1);
    return decodeValue(header, eq + 1, semi < 0 ? header.length : semi);
  }
  return;
}

function readCookies(header: string, target: Map<string, string>): void {
  let pos = 0;
  while (pos < header.length) {
    const equal = header.indexOf("=", pos);
    if (equal < 0) break;
    const name = header.slice(header.lastIndexOf(";", equal) + 1, equal).trim();
    const semi = header.indexOf(";", equal + 1);
    const end = semi < 0 ? header.length : semi;
    pos = end + 1;
    if (name && !target.has(name)) target.set(name, decodeValue(header, equal + 1, end));
  }
}

const pendingKey = (name: string, o: CookieOptions) =>
  `${name}\0${o.path ?? ""}\0${o.domain ?? ""}`;

interface SecondCookie {
  readonly header: string;
  readonly name: string;
  readonly value: string | undefined;
}

export class CookieJar {
  /** @internal Plain inline fields (no ES `#private`) so short-lived jars can be scalar-replaced. */
  readonly _request: BunRequest;
  // Snapshot on first access, even on a miss. Promote to a map on enumeration or a third name.
  _incoming: string | SecondCookie | Map<string, string> | undefined = undefined;
  _firstName: string | undefined = undefined;
  _firstValue: string | undefined = undefined;
  _pending: Map<string, string> | undefined = undefined;

  constructor(request: BunRequest) {
    this._request = request;
  }
  _read(): Map<string, string> {
    const incoming = this._incoming;
    if (isMap(incoming)) return incoming;
    const parsed = new Map<string, string>();
    const header = isString(incoming) ? incoming : incoming?.header;
    readCookies(header ?? this._request.headers.get("cookie") ?? "", parsed);
    this._firstName = this._firstValue = undefined;
    return (this._incoming = parsed);
  }
  get(name: string): string | undefined {
    const incoming = this._incoming;
    if (incoming === undefined) {
      const header = (this._incoming = this._request.headers.get("cookie") ?? "");
      this._firstName = name;
      return (this._firstValue = findCookie(header, name));
    }
    if (isMap(incoming)) return incoming.get(name);
    if (incoming === "" || name === this._firstName) return this._firstValue;
    if (isString(incoming)) {
      const value = findCookie(incoming, name);
      this._incoming = { header: incoming, name, value };
      return value;
    }
    if (name === incoming.name) return incoming.value;
    return this._read().get(name);
  }
  has(name: string): boolean {
    return this.get(name) !== undefined;
  }
  entries(): IterableIterator<[string, string]> {
    return this._read().entries();
  }
  getAll(): Readonly<Record<string, string>> {
    const out = Object.create(null) as Record<string, string>;
    for (const [k, v] of this._read()) out[k] = v;
    return Object.freeze(out);
  }
  set(name: string, value: string, options: CookieOptions = {}): this {
    assertCookieOptions(name, options);
    this._setTrusted(name, value, options);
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
    this._deleteTrusted(name, options);
    return this;
  }
  /** @internal Fast path for pre-validated cookie options (e.g. `SessionManager`). */
  _setTrusted(name: string, value: string, options: CookieOptions): void {
    (this._pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, value, options).serialize(),
    );
  }
  /** @internal Fast path for pre-validated signed cookie writes (e.g. `SessionManager`). */
  _setSignedTrusted(name: string, value: string, secret: string, options: CookieOptions): void {
    this._setTrusted(name, signCookie(name, value, secret), options);
  }
  /** @internal Fast path for pre-normalized cookie secrets (e.g. `SessionManager`). */
  _getSignedTrusted(name: string, keys: readonly string[]): string | undefined {
    return verifyCookie(name, this.get(name), keys);
  }
  /** @internal Fast path for pre-validated cookie deletion (e.g. `SessionManager`). */
  _deleteTrusted(name: string, options: CookieOptions): void {
    (this._pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, "", { ...options, maxAge: 0, expires: EPOCH }).serialize(),
    );
  }
  get hasPending(): boolean {
    return (this._pending?.size ?? 0) > 0;
  }
  apply(response: Response): Response {
    if (!this._pending?.size) return response;
    try {
      for (const c of this._pending.values()) response.headers.append("set-cookie", c);
      return response;
    } catch {
      const headers = new Headers(response.headers);
      for (const c of this._pending.values()) headers.append("set-cookie", c);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  }
}
