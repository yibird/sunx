# Cookies & Signed Cookies

`@sunxjs/http` exposes a zero-dependency `CookieJar` on every request via `ctx.cookies` (`input.cookies` inside route handlers). It handles lazy RFC 6265 request `Cookie` parsing, browser security validation, HMAC-SHA256 signing with zero-downtime key rotation, and deferred `Set-Cookie` emission.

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
import { Controller, Get, type Input } from "@sunxjs/http";

@Controller("/preferences")
export class PreferencesController {
  @Get("/")
  show(input: Input) {
    const theme = input.cookies.get("theme") ?? "system";
    const hasConsent = input.cookies.has("cookie_consent");
    const all = input.cookies.getAll();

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
import { Controller, Post, type Input } from "@sunxjs/http";

@Controller("/auth")
export class AuthController {
  @Post("/login")
  login(input: Input) {
    // Expire legacy path cookie while issuing a new host-locked root session cookie (chainable)
    input.cookies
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
  logout(input: Input) {
    // Match original path / domain and prefix attributes when deleting
    input.cookies.delete("__Host-session", {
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
import { Controller, Get, Post, UnauthorizedError, type CookieSecret, type Input } from "@sunxjs/http";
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
  issue(input: Input) {
    input.cookies.setSigned("__Host-uid", "user_42", this.#secrets, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    return { issued: true };
  }

  @Get("/me")
  me(input: Input) {
    const userId = input.cookies.getSigned("__Host-uid", this.#secrets);
    if (!userId) {
      throw new UnauthorizedError("Invalid or missing signed session cookie");
    }
    return { userId };
  }
}
```

## Production Security Pairing: Cookies + CORS + CSRF

When authenticating browser clients with cookies (especially across subdomains or separate frontend/API origins), layer three controls together:

1. **Harden cookie attributes**: Prefer `__Host-` prefix, `httpOnly: true`, `secure: true`, and `sameSite: "lax"` (use `sameSite: "none"` only when cross-site cookie delivery is explicitly required).
2. **Explicit CORS allowlist**: When enabling `credentials: true` in `cors()`, configure an explicit `origin` allowlist (strings and/or `RegExp` patterns) instead of wildcard reflection.
3. **Enable `csrf()` middleware**: Combine Fetch Metadata (`Sec-Fetch-Site`), `Origin`/`Referer` validation, and optional stateless double-submit cookies (`doubleSubmit: true`) to block cross-site state-changing requests (see [Middleware, State & Errors](/en/web/middleware-and-errors#2-csrfoptions)).

```ts
import { HttpModule, cors, csrf, securityHeaders } from "@sunxjs/http";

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
    securityHeaders({ hsts: true }),
  ],
});
```

## Zero-Port Cookie Testing with `app.inject()`

Test cookie issuance and verification without binding a TCP port by inspecting `res.headers.getSetCookie()` and passing the `cookie` header back into `app.inject()`:

```ts
import { describe, expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";

describe("Auth cookies", () => {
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
});
```
