# @sunxjs/http-proxy

Zero-dependency, zero-buffered streaming HTTP reverse proxy and API gateway middleware for `@sunxjs/http`, driven by Bun's native `fetch()`. Streams request and response bodies without buffering, strips RFC 9110 hop-by-hop and `Connection`-nominated headers, attaches `X-Forwarded-*`, enforces `504 Gateway Timeout`, and locks target origins against SSRF.

## Installation

```bash
bun add @sunxjs/http-proxy
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { proxy } from "@sunxjs/http-proxy";

HttpModule.forRoot({
  server: { trustedProxies: 1 },
  middleware: [
    proxy({
      prefix: "/api/orders",
      stripPrefix: true,
      target: "http://orders.internal:4002",
      timeoutMs: 10_000,
    }),
  ],
});
```
