# Basic Auth

`@sunxjs/http-basic-auth` is a zero-dependency RFC 7617 HTTP Basic Authentication middleware built to protect **internal admin endpoints**, **Prometheus `/metrics` scraping**, and **staging previews**. Static credentials are pre-hashed with SHA-256 at startup and verified via non-short-circuiting `timingSafeEqual` on every request—including unknown usernames—to eliminate timing-based user enumeration.

## Installation

```bash
bun add @sunxjs/http-basic-auth
```

## Quick Start

### Protect `/metrics` or Internal Admin Controllers

```ts
import { Controller, Get, Middleware, type HttpContext } from "@sunxjs/http";
import { basicAuth, getBasicAuthUser } from "@sunxjs/http-basic-auth";

@Controller("/internal")
@Middleware(
  basicAuth({
    username: "prometheus",
    password: process.env.METRICS_PASSWORD!,
    realm: "Prometheus Metrics",
  }),
)
export class InternalMetricsController {
  @Get("/metrics")
  scrape(ctx: HttpContext) {
    const scraper = ctx.basicAuthUser ?? getBasicAuthUser(ctx);
    return `# authenticated_scraper="${scraper}"\nprocess_up 1\n`;
  }
}
```

### Protect a Staging Preview (Multi-User + Health Probe Exemption)

```ts
import { HttpModule } from "@sunxjs/http";
import { basicAuth } from "@sunxjs/http-basic-auth";

export const http = HttpModule.forRoot({
  middleware: [
    basicAuth({
      realm: "Staging Preview",
      users: {
        pm_alice: process.env.STAGING_ALICE_PASS!,
        qa_runner: process.env.STAGING_QA_PASS!,
      },
      skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
    }),
  ],
});
```

## Security & Performance Design

1. **Startup SHA-256 Pre-Hashing**: Every static username and password is hashed once at startup into a fixed 32-byte `Uint8Array` via `Bun.CryptoHasher("sha256")` so plaintext passwords are not retained in memory. Invalid RFC 7617 usernames containing `:`, empty passwords, duplicate usernames, and header-injecting `realm` values fail fast with `HttpDefinitionError`.
2. **Anti-Enumeration Constant-Time Verification**: Every inbound request computes 32-byte SHA-256 digests of both the candidate username and password and runs **non-short-circuiting** `timingSafeEqual(userHash)` + `timingSafeEqual(passHash)` across every configured credential—unknown usernames, malformed headers, and wrong passwords execute identical cryptographic work.
3. **RFC 7617 Challenge Headers**: Unauthenticated requests receive `401 Unauthorized` with `WWW-Authenticate: Basic realm="...", charset="UTF-8"` and `Cache-Control: no-store`.
4. **Zero-Promise `sync: true` Fast Path**: Runs 100% synchronously with zero `Promise` allocation and exposes the verified username on `ctx.basicAuthUser` (and `getBasicAuthUser(ctx)`).

## Options (`BasicAuthOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `users` | `Record<string, string> \| readonly BasicAuthCredential[]` | — | Static credential map or array (mutually exclusive with `username` / `password`) |
| `username` | `string` | — | Single-user shorthand username (must be paired with `password`) |
| `password` | `string` | — | Single-user shorthand password (must be paired with `username`) |
| `realm` | `string` | `"Restricted"` | Protection realm in `WWW-Authenticate` (validated against control chars, quotes, and backslashes) |
| `maxHeaderBytes` | `number` | `8_192` | Maximum accepted `Authorization` header length to block Base64/hash DoS |
| `message` | `string` | `"Unauthorized"` | `401` error message |
| `skip` | `(ctx: HttpContext) => boolean` | — | Per-request bypass predicate |
| `onUnauthorized` | `(ctx: HttpContext, wwwAuthenticate: string) => Response \| Promise<Response>` | — | Custom `401` response factory |
