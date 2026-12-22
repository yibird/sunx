# @sunxjs/http-etag

Zero-dependency RFC 9110 SHA-256 weak/strong ETag generation and `If-None-Match` (`304 Not Modified`) negotiation middleware for `@sunxjs/http`.

## Install

```bash
bun add @sunxjs/http-etag
```

## Usage

```ts
import { Controller, Get, Middleware } from "@sunxjs/http";
import { etag } from "@sunxjs/http-etag";

@Controller("/catalog")
export class CatalogController {
  @Get("/items")
  @Middleware(etag())
  list() {
    return [{ id: 1, name: "Sunx" }];
  }
}
```
