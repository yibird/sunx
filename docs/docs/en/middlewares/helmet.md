# Helmet Security Headers (`@sunxjs/http-helmet`)

`@sunxjs/http-helmet` precomputes a static header table at startup and sets standard HTTP security headers only when not already set by downstream route handlers. Also exported as `securityHeaders`.

## Installation

```bash
bun add @sunxjs/http-helmet
```

## API

### `helmet(options?: HelmetOptions): HttpMiddleware`

Alias: `securityHeaders` (`SecurityHeadersOptions = HelmetOptions`). Pass `false` for any default header to disable it.

| Option | Response Header | Type | Default |
| --- | --- | --- | --- |
| `contentTypeOptions` | `X-Content-Type-Options` | `string \| false` | `"nosniff"` |
| `frameOptions` | `X-Frame-Options` | `"DENY" \| "SAMEORIGIN" \| string \| false` | `"DENY"` |
| `referrerPolicy` | `Referrer-Policy` | `string \| false` | `"no-referrer"` |
| `crossOriginOpenerPolicy` | `Cross-Origin-Opener-Policy` | `string \| false` | `"same-origin"` |
| `crossOriginResourcePolicy` | `Cross-Origin-Resource-Policy` | `string \| false` | Unset |
| `hsts` | `Strict-Transport-Security` | `boolean \| string \| HstsOptions` | Unset (`true` → `max-age=31536000; includeSubDomains`) |
| `csp` | `Content-Security-Policy` | `string \| false` | Unset |
| `permissionsPolicy` | `Permissions-Policy` | `string \| false` | Unset |

### `HstsOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxAge` | `number` | `31_536_000` | HSTS max-age in seconds (non-negative integer) |
| `includeSubDomains` | `boolean` | `true` | Append `includeSubDomains` |
| `preload` | `boolean` | `false` | Append `preload` |

## Examples

### Basic: Default Security Baseline

```ts
import { HttpModule } from "@sunxjs/http";
import { helmet } from "@sunxjs/http-helmet";

export const http = HttpModule.forRoot({
  middleware: [helmet()],
});
```

### Advanced: Full Production HTTPS Policy

```ts
import { HttpModule } from "@sunxjs/http";
import { helmet } from "@sunxjs/http-helmet";

export const http = HttpModule.forRoot({
  middleware: [
    helmet({
      hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
      csp: "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'",
      frameOptions: "SAMEORIGIN",
      crossOriginResourcePolicy: "same-site",
      permissionsPolicy: "camera=(), microphone=(), geolocation=()",
    }),
  ],
});
```
