# Cookies & Sessions

`@sunxjs/http` provides two zero-dependency state primitives side by side:

- **Cookies (`ctx.cookies` / `ctx.cookies`)**: Built into `@sunxjs/http`, `CookieJar` handles lazy RFC 6265 request `Cookie` parsing, browser security prefix enforcement, HMAC-SHA256 signing with zero-downtime key rotation, and deferred `Set-Cookie` emission.
- **Sessions (`ctx.session` / `ctx.session` + `getSession<T>(ctx)`)**: Built directly into `@sunxjs/http` alongside `CookieJar` (no middleware package required), configured via `HttpModule.forRoot({ session })` with a pluggable `SessionStore` and a lazy bounded `MemorySessionStore` default (zero overhead on routes that never access `session`), supporting signed cookies, key rotation, session-fixation protection (`regenerate()`), one-time flash messages, rolling expiration (`rolling`), and error-path commit.

| Dimension | Cookies / Signed Cookies | Built-in Session (`ctx.session`) | `@sunxjs/auth` |
| --- | --- | --- | --- |
| Storage location | Client `Cookie` header | Server `SessionStore` (client holds ID only) | Auth module session model |
| Typical use case | Theme preferences, tamper-evident flags, CSRF tokens | Shopping carts, multi-step forms, flash notices, general state | Full identity, login, RBAC & authorization |
| Capacity & privacy | Limited to ~4KB by browsers; signing is **not** encryption | Bounded by store; sensitive payloads stay server-side | Tailored for user identity & security |
| Primary API | `ctx.cookies.get/set/setSigned/getSigned` | `ctx.session`, `getSession<T>(ctx)`, `HttpModule.forRoot({ session })` | Auth services & guards |

## How It Works: Lazy Parsing & Deferred Commit

- **Zero overhead when unused**: If a request never touches `ctx.cookies`, the `Cookie` header is never parsed and no internal `Map` is allocated.
- **Deferred `Set-Cookie` commit**: Every `set()`, `setSigned()`, and `delete()` call made across global middleware, route middleware, or the handler is flushed as individual `Set-Cookie` headers right before the response is sent.
- **Immutable header safety**: `CookieJar.apply()` appends in-place when possible and cleanly clones the `Response` when encountering immutable `Response.headers` (such as `Response.redirect()`).
- **Preserved on error paths**: Pending cookies are preserved across normal responses, `ErrorFilter` error responses, and `504` timeout responses.

## Reading Request Cookies

`CookieJar` provides four read methods:

| Method | Return Type | Description |
| --- | --- | --- |
| `get(name)` | `string \| undefined` | Reads the value of a single cookie by name |
| `has(name)` | `boolean` | Checks whether the request contains a cookie with the given name |
| `getAll()` | `Readonly<Record<string, string>>` | Returns a frozen, **null-prototype** object containing all parsed cookies (safe against prototype pollution) |
| `entries()` | `IterableIterator<[string, string]>` | Iterates over all parsed `[name, value]` pairs |

### RFC 6265 Parsing Guarantees

- **Quoted value unwrapping** (RFC 6265 §4.1.1): Strips matching leading and trailing double quotes around cookie values.
- **Tolerant decoding**: Applies `decodeURIComponent()` and gracefully falls back to the raw value on malformed percent-encoding instead of crashing the request.
- **First-value-wins** (RFC 6265 §5.4): When duplicate cookie names appear in the `Cookie` header, the first occurrence (typically the most specific path) takes precedence.

```ts
import { Controller, Get, type RouteContext } from "@sunxjs/http";

@Controller("/preferences")
export class PreferencesController {
  @Get("/")
  show(ctx: RouteContext) {
    const theme = ctx.cookies.get("theme") ?? "system";
    const hasConsent = ctx.cookies.has("cookie_consent");
    const all = ctx.cookies.getAll();

    return { theme, hasConsent, all };
  }
}
```

## Setting & Deleting Cookies

### `set(name, value, options?)` and `delete(name, options?)`

`CookieOptions` maps directly to Bun's native `Omit<Bun.CookieInit, "name" | "value">`:

| Option | Type | Description |
| --- | --- | --- |
| `path` | `string` | Cookie path scope; set `"/"` explicitly for session cookies |
| `domain` | `string` | Cookie domain; omit for host-only cookies |
| `maxAge` | `number` | Relative lifetime in seconds |
| `expires` | `Date \| number \| string` | Absolute expiration timestamp |
| `httpOnly` | `boolean` | Blocks client-side `document.cookie` access (mitigates XSS session theft) |
| `secure` | `boolean` | Transmits cookie over HTTPS only |
| `sameSite` | `"strict" \| "lax" \| "none"` | Cross-site dispatch policy; `"none"` requires `secure: true` |
| `partitioned` | `boolean` | Enables CHIPS partitioned cookies (requires `secure: true`) |

### Browser Security Prefix & Attribute Enforcement

Browsers silently discard `Set-Cookie` headers that violate prefix or `SameSite=None` rules, causing hard-to-diagnose authentication bugs. `CookieJar` validates these constraints immediately on `set()`, `setSigned()`, and `delete()`, throwing `HttpDefinitionError` when invalid:

- `__Secure-` prefix: requires `secure: true`.
- `__Host-` prefix: requires `secure: true`, no `domain`, and `path` unset or `"/"`.
- `sameSite: "none"`: requires `secure: true`.

### Safe Same-Request Multi-Path Migration

Pending entries are keyed by `name + path + domain`:
- Calling `set()` repeatedly with the same `name + path + domain` overwrites the earlier entry.
- Cookies sharing the same `name` across different `path` or `domain` values coexist safely in the **same response**, enabling clean migrations:

```ts
import { Controller, Post, type RouteContext } from "@sunxjs/http";

@Controller("/auth")
export class AuthController {
  @Post("/login")
  login(ctx: RouteContext) {
    // Expire legacy path cookie while issuing a new host-locked root session cookie (chainable)
    ctx.cookies
      .delete("sid", { path: "/legacy", httpOnly: true, secure: true })
      .set("__Host-session", "tok_live_abc", {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 7,
      });

    return { ok: true };
  }

  @Post("/logout", { status: 204 })
  logout(ctx: RouteContext) {
    // Match original path / domain and prefix attributes when deleting
    ctx.cookies.delete("__Host-session", {
      httpOnly: true,
      secure: true,
      path: "/",
    });
    return null;
  }
}
```

## Signed Cookies & Zero-Downtime Key Rotation

For tamper-evident client-side cookies (user identifiers, experiment buckets, remember-me tokens), use the built-in HMAC-SHA256 signing methods:

- **`setSigned(name, value, secret, options?)`**: Signs and writes `s:<value>.<base64url-mac>`.
- **`getSigned(name, secret)`**: Verifies prefix and MAC; returns `undefined` if missing, malformed, or tampered.

### Security Properties

1. **Name-bound MAC**: The HMAC covers `name=value` (not just `value`), preventing cookie-transplantation attacks where a valid signed value from one cookie is copied into another cookie name.
2. **Constant-time verification**: Uses `node:crypto`'s `timingSafeEqual` to eliminate timing side-channels.
3. **Strict secret validation**: `CookieSecret` accepts a non-empty `string` or non-empty `readonly string[]`; empty strings or arrays containing empty keys throw `HttpDefinitionError`.
4. **Signing is not encryption**: HMAC guarantees integrity and authenticity, while `value` itself remains readable in `s:<value>.<mac>`. Never store secrets or sensitive PII directly inside a signed cookie.

### Zero-Downtime Key Rotation

When passing an array of secrets to `setSigned()` / `getSigned()`:
- **Signing** always uses the **first** key in the array.
- **Verification** tries each key in order and succeeds on the first match.

Three-step rotation workflow:

1. Generate `SECRET_V2` and deploy `[SECRET_V2, SECRET_V1]` — newly issued cookies are signed with `V2`, while existing `V1` cookies continue to verify.
2. Wait for the previous `maxAge` window to expire (or opportunistically re-sign active sessions on read).
3. Deploy `[SECRET_V2]` to retire `SECRET_V1`.

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, UnauthorizedError, type CookieSecret, type RouteContext } from "@sunxjs/http";
import { AppConfig } from "./config.ts";

@Injectable(AppConfig)
@Controller("/session")
export class SessionController {
  readonly #secrets: CookieSecret;

  constructor(config: AppConfig) {
    // e.g. ["new-secret-2026-06", "old-secret-2026-01"]
    this.#secrets = config.values.http.cookieSecrets;
  }

  @Post("/issue")
  issue(ctx: RouteContext) {
    ctx.cookies.setSigned("__Host-uid", "user_42", this.#secrets, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    return { issued: true };
  }

  @Get("/me")
  me(ctx: RouteContext) {
    const userId = ctx.cookies.getSigned("__Host-uid", this.#secrets);
    if (!userId) {
      throw new UnauthorizedError("Invalid or missing signed session cookie");
    }
    return { userId };
  }
}
```

## Sessions

Server-side sessions are built directly into `@sunxjs/http` alongside cookies—no middleware registration is required. Access `ctx.session` / `ctx.session` (or typed `getSession<T>(ctx)`) in any handler or middleware; under the default configuration, routes that never read `session` incur **zero allocations and zero pipeline overhead**. Only a 256-bit random `sid` (or HMAC-signed `s:<sid>.<mac>`) is sent to the browser; all session payload data stays in a pluggable `SessionStore`.

### Configuring `HttpModule.forRoot({ session })`

```ts
import { HttpModule, MemorySessionStore } from "@sunxjs/http";

export interface AppSession {
  userId?: string;
  role?: "admin" | "member";
  cartCount?: number;
}

const http = HttpModule.forRoot({
  session: {
    name: "__Host-sid",
    secret: [process.env.SESSION_SECRET_V2!, process.env.SESSION_SECRET_V1!],
    ttlMs: 1000 * 60 * 60 * 24 * 7,
    rolling: true,
    store: new MemorySessionStore<AppSession>(10_000),
    cookie: {
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    },
    skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
  },
});
```

Common `HttpModuleOptions.session` (`boolean | SessionOptions<T>`, enabled lazily by default; pass `false` to disable) fields (unknown keys, invalid `ttlMs`, empty `secret`, and browser-rejected cookie prefixes/attributes fail fast at startup with `HttpDefinitionError`):

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `secret` | `CookieSecret` | `undefined` | Optional HMAC-SHA256 secret or rotation array `[V2, V1]`; tampered cookies are rejected **before** calling `store.get()` |
| `name` | `string` | `"sid"` | Session cookie name (validates `__Secure-` / `__Host-` prefix rules) |
| `ttlMs` | `number` | `86_400_000` (24h) | Server-side session lifetime in milliseconds |
| `store` | `SessionStore<T>` | `new MemorySessionStore(maxEntries)` | Pluggable persistence backend (sync or async) |
| `maxEntries` | `number` | `10_000` | Maximum entries kept by the default `MemorySessionStore` |
| `cookie` | `CookieOptions` | `{ path: "/", httpOnly: true, sameSite: "lax", maxAge: Math.floor(ttlMs / 1000) }` | Pass `cookie: { maxAge: undefined }` for a browser-session cookie |
| `rolling` | `boolean` | `false` | Slide session TTL and re-emit `Set-Cookie` on every active request (uses `store.touch` when available) |
| `saveUninitialized` | `boolean` | `false` | Persist and emit cookies for untouched new sessions |
| `genId` | `(ctx: HttpContext) => string` | 256-bit `base64url` random ID | Custom session ID generator (must return a non-empty string) |
| `skip` | `(ctx: HttpContext) => boolean \| Promise<boolean>` | `undefined` | Bypass session loading and committing (e.g. health probes, static assets) |

### Using `ctx.session` & `getSession<T>(ctx)` in Controllers

Both `ctx.session` and `getSession<T>(ctx)` work directly in plain and schema-validated `RouteContext` handlers.

| Property / Method | Return Type | Description |
| --- | --- | --- |
| `id` | `string` | Current session ID |
| `isNew` / `isDirty` / `isDestroyed` | `boolean` | Lifecycle status flags |
| `data` | `Readonly<T>` | Frozen null-prototype shallow copy (prevents silent unpersisted mutations) |
| `get(key)` / `has(key)` | `T[K] \| undefined` / `boolean` | Safe field reads backed by `Object.hasOwn` |
| `set(key, value)` | `this` | Writes a field and marks dirty (rejects `__proto__` / `constructor` / `prototype`) |
| `delete(key)` | `boolean` | Deletes a field; marks dirty only when present |
| `clear()` | `this` | Clears all session data and flash messages |
| `touch()` | `this` | Extends TTL on commit without rewriting unchanged payloads (uses `store.touch` fast path) |
| `regenerate(nextData?)` | `this` | Rotates the session ID and deletes old persisted ID(s) to mitigate session fixation |
| `destroy()` | `void` | Deletes the store entry and expires the client cookie (`Max-Age=0`); rejects later mutations |
| `flash(key, value)` | `this` | Stores a one-time flash value across redirects |
| `peekFlash<V>(key)` | `V \| undefined` | Reads a flash value without removing it |
| `consumeFlash<V>(key)` | `V \| undefined` | Reads and immediately removes a flash value |

> Session commits run automatically inside `HttpServer` before flushing response cookies, so **session writes and destructions plus their `Set-Cookie` headers are preserved even when handlers throw or `ErrorFilter` handles an error**.

### Session Fixation Protection (`regenerate()`) & Logout (`destroy()`)

```ts
import { Controller, Get, getSession, Post, type RouteContext } from "@sunxjs/http";
import type { AppSession } from "./session.ts";

@Controller("/account")
export class AccountController {
  @Post("/login")
  login(ctx: RouteContext) {
    const sess = getSession<AppSession>(ctx);
    // Rotate ID and delete the previous persisted session ID on privilege elevation
    sess.regenerate({ userId: "user_42", role: "member" });
    return { ok: true, sessionId: sess.id };
  }

  @Get("/me")
  me(ctx: RouteContext) {
    const sess = getSession<AppSession>(ctx);
    return { isNew: sess.isNew, user: sess.get("userId") ?? null };
  }

  @Post("/logout", { status: 204 })
  logout(ctx: RouteContext) {
    // Deletes the stored session and sends Max-Age=0 to expire the client cookie
    getSession<AppSession>(ctx).destroy();
    return null;
  }
}
```

### One-Time Flash Messages (PRG Redirect Flow)

Flash values persist alongside `SessionRecord` (JSON-safe) without polluting `session.data`:

```ts
import { Controller, Get, Post, type RouteContext } from "@sunxjs/http";

@Controller("/forms")
export class FormController {
  @Post("/submit")
  submit(ctx: RouteContext) {
    ctx.session.flash("notice", "Settings saved");
    return ctx.redirect("/forms/done", 303);
  }

  @Get("/done")
  done(ctx: RouteContext) {
    const notice = ctx.session.consumeFlash<string>("notice");
    return { notice: notice ?? null };
  }
}
```

### Pluggable `SessionStore` & Production Guidance

`MemorySessionStore` includes bounded `maxEntries` eviction (reclaiming up to 16 expired entries before dropping the oldest active key), `structuredClone` isolation, and a lazy `.unref()`'d sweep timer—ideal for single-instance servers, development, and tests. **For multi-instance production deployments, implement `SessionStore` on top of Redis or `@sunxjs/cache`**:

```ts
import type { SessionData, SessionRecord, SessionStore } from "@sunxjs/http";

export class RedisSessionStore<T extends object = SessionData> implements SessionStore<T> {
  constructor(
    private readonly redis: {
      get(key: string): Promise<string | null>;
      set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
      del(key: string): Promise<unknown>;
      pexpire(key: string, ttlMs: number): Promise<unknown>;
    },
    private readonly prefix = "sess:",
  ) {}

  async get(id: string): Promise<SessionRecord<T> | undefined> {
    const raw = await this.redis.get(this.prefix + id);
    if (!raw) return undefined;
    const record = JSON.parse(raw) as SessionRecord<T>;
    return record.expiresAt > Date.now() ? record : undefined;
  }

  async set(id: string, record: SessionRecord<T>, ttlMs: number): Promise<void> {
    await this.redis.set(this.prefix + id, JSON.stringify(record), "PX", Math.ceil(ttlMs));
  }

  async delete(id: string): Promise<void> {
    await this.redis.del(this.prefix + id);
  }

  async touch(id: string, _expiresAt: number, ttlMs: number): Promise<void> {
    await this.redis.pexpire(this.prefix + id, Math.ceil(ttlMs));
  }
}
```

## Production Security Pairing: Cookies + CORS + CSRF

When authenticating browser clients with cookies (especially across subdomains or separate frontend/API origins), layer three controls together:

1. **Harden cookie attributes**: Prefer `__Host-` prefix, `httpOnly: true`, `secure: true`, and `sameSite: "lax"` (use `sameSite: "none"` only when cross-site cookie delivery is explicitly required).
2. **Explicit CORS allowlist**: When enabling `credentials: true` in `cors()`, configure an explicit `origin` allowlist (strings and/or `RegExp` patterns) instead of wildcard reflection.
3. **Enable `csrf()` middleware**: Combine Fetch Metadata (`Sec-Fetch-Site`), `Origin`/`Referer` validation, and optional stateless double-submit cookies (`doubleSubmit: true`) to block cross-site state-changing requests (see [Middleware](/en/web/middleware-and-errors)).

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";
import { helmet } from "@sunxjs/http-helmet";

const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: [
        "https://app.example.com",
        /^https:\/\/[a-z0-9-]+\.preview\.example\.com$/,
      ],
      credentials: true,
      maxAge: 600,
    }),
    csrf({
      trustedOrigins: ["https://app.example.com"],
      doubleSubmit: {
        cookieName: "csrf-token",
        headerName: "x-csrf-token",
        cookieOptions: {
          path: "/",
          secure: true,
          sameSite: "lax",
          httpOnly: false, // frontend reads and echoes it in x-csrf-token header
        },
      },
      skip: (ctx) => ctx.path.startsWith("/webhooks/"),
    }),
    helmet({ hsts: true }),
  ],
});
```

## Zero-Port Cookie & Session Testing with `app.inject()`

Test cookies and server-side sessions without binding a TCP port by inspecting `res.headers.getSetCookie()` and passing the `cookie` header back into `app.inject()`:

```ts
import { describe, expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";

describe("Auth cookies & sessions", () => {
  test("issues and verifies signed cookie", async () => {
    await using app = await HttpFactory.create(rootModule);

    const loginRes = await app.inject({ method: "POST", url: "/session/issue" });
    expect(loginRes.status).toBe(201);

    const setCookies = loginRes.headers.getSetCookie();
    expect(setCookies.length).toBe(1);
    const cookiePair = setCookies[0]!.split(";")[0]!;

    const meRes = await app.inject({
      url: "/session/me",
      headers: { cookie: cookiePair },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({ userId: "user_42" });
  });

  test("persists, rotates, and destroys server-side session", async () => {
    await using app = await HttpFactory.create(rootModule);

    const loginRes = await app.inject({ method: "POST", url: "/account/login" });
    expect(loginRes.status).toBe(201);
    const sessionCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;

    const meRes = await app.inject({
      url: "/account/me",
      headers: { cookie: sessionCookie },
    });
    expect(await meRes.json()).toEqual({ isNew: false, user: "user_42" });

    const logoutRes = await app.inject({
      method: "POST",
      url: "/account/logout",
      headers: { cookie: sessionCookie },
    });
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.getSetCookie()[0]).toContain("Max-Age=0");
  });
});
```
