# @sunxjs/http-body-limit

Zero-dependency request payload size limit middleware (`Content-Length` zero-copy fast reject + bounded chunked stream scanning) for `@sunxjs/http`.

## Install

```bash
bun add @sunxjs/http-body-limit
```

## Usage

```ts
import { Controller, Middleware, Post, type HttpContext } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";

@Controller("/notes")
export class NotesController {
  @Post("/")
  @Middleware(bodyLimit({ maxBytes: 64 * 1024 }))
  async create(ctx: HttpContext) {
    return await ctx.req.json();
  }
}
```
