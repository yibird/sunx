# @sunxjs/http-basic-auth

Zero-dependency RFC 7617 HTTP Basic Authentication middleware for `@sunxjs/http` designed to protect internal endpoints, Prometheus `/metrics` scraping, and staging previews. Static credentials are SHA-256 pre-hashed at startup and verified via non-short-circuiting `timingSafeEqual` across every request—including unknown usernames—to prevent timing-based user enumeration.

## Installation

```bash
bun add @sunxjs/http-basic-auth
```

## Quick Start

```ts
import { Controller, Get, HttpModule, Middleware, type HttpContext } from "@sunxjs/http";
import { basicAuth, getBasicAuthUser } from "@sunxjs/http-basic-auth";

// Protect Prometheus /metrics with single-account shorthand
@Controller("/internal")
@Middleware(
  basicAuth({
    username: "prometheus",
    password: process.env.METRICS_PASSWORD!,
    realm: "Metrics",
  }),
)
class MetricsController {
  @Get("/metrics")
  scrape(ctx: HttpContext) {
    return `# scraped by ${ctx.basicAuthUser ?? getBasicAuthUser(ctx)}\nup 1\n`;
  }
}

// Or protect a staging preview globally with multiple static accounts
const http = HttpModule.forRoot({
  middleware: [
    basicAuth({
      realm: "Staging Preview",
      users: {
        alice: process.env.STAGING_ALICE_PASS!,
        qa_bot: process.env.STAGING_QA_PASS!,
      },
      skip: (ctx) => ctx.path === "/livez",
    }),
  ],
});
```

## Security Properties

- **Startup SHA-256 Pre-Hashing**: Plaintext passwords are hashed into 32-byte `Uint8Array` digests at startup and discarded.
- **Anti-Enumeration Constant-Time Verification**: Every request hashes both the candidate username and password with SHA-256 and evaluates `timingSafeEqual` on both digests for **every** configured credential without JavaScript `&&` short-circuiting—unknown usernames perform the exact same cryptographic work as valid usernames.
- **Zero-Promise `sync: true` Fast Path**: Verification runs 100% synchronously with zero `Promise` allocation.
