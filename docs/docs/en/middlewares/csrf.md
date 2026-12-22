# CSRF Protection (`@sunxjs/http-csrf`)

`@sunxjs/http-csrf` protects cookie-authenticated state-changing endpoints using browser Fetch Metadata (`Sec-Fetch-Site`), `Origin`/`Referer` verification, and optional stateless double-submit cookies compared in constant time via `timingSafeEqual`. Failed checks throw `ForbiddenError` (`403`).

## Installation

```bash
bun add @sunxjs/http-csrf
```

## API

### `csrf(options?: CsrfOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `safeMethods` | `readonly string[]` | `["GET", "HEAD", "OPTIONS"]` | Safe HTTP methods exempt from CSRF checks |
| `trustedOrigins` | `readonly (string \| RegExp)[]` | `[]` | Additional trusted cross-site origins |
| `allowSameSite` | `boolean` | `false` | Allow `Sec-Fetch-Site: same-site` requests |
| `requireOrigin` | `boolean` | `true` without `doubleSubmit`, else `false` | Reject requests missing `Sec-Fetch-Site`, `Origin`, and `Referer` |
| `doubleSubmit` | `boolean \| CsrfDoubleSubmitOptions` | `undefined` | Enables stateless double-submit cookie verification |
| `skip` | `(ctx: HttpContext) => boolean \| Promise<boolean>` | `undefined` | Skip verification when returning `true` |
| `message` | `string` | `"CSRF validation failed"` | Error message for `ForbiddenError` |

### `CsrfDoubleSubmitOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `cookieName` | `string` | `"csrf-token"` | Cookie name for the 32-byte random CSRF token |
| `headerName` | `string` | `"x-csrf-token"` | Header name expected on state-changing requests |
| `cookieOptions` | `CookieOptions` | `{ path: "/", sameSite: "lax", httpOnly: false }` | Override cookie attributes |

## Examples

### Basic: Fetch Metadata & Origin Allowlist

```ts
import { HttpModule } from "@sunxjs/http";
import { csrf } from "@sunxjs/http-csrf";

export const http = HttpModule.forRoot({
  middleware: [
    csrf({
      trustedOrigins: ["https://app.example.com"],
      allowSameSite: false,
      skip: (ctx) => ctx.path.startsWith("/webhooks/"),
    }),
  ],
});
```

### Advanced: Double-Submit Cookie with CORS

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";

export const http = HttpModule.forRoot({
  middleware: [
    cors({ origin: ["https://app.example.com"], credentials: true }),
    csrf({
      trustedOrigins: ["https://app.example.com"],
      doubleSubmit: {
        cookieName: "csrf-token",
        headerName: "x-csrf-token",
        cookieOptions: {
          path: "/",
          secure: true,
          sameSite: "lax",
          httpOnly: false,
        },
      },
      skip: (ctx) => ctx.path.startsWith("/webhooks/") || ctx.path === "/livez",
    }),
  ],
});
```
