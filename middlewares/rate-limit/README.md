# @sunxjs/http-rate-limit

Zero-dependency fixed-window HTTP rate limiting middleware with bounded LRU memory store and pluggable `RateLimitStore` backends for `@sunxjs/http`.

## Install

```bash
bun add @sunxjs/http-rate-limit
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

HttpModule.forRoot({
  middleware: [
    rateLimit({
      limit: 100,
      windowMs: 60_000,
    }),
  ],
});
```
