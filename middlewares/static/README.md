# @sunxjs/http-static

Zero-dependency, zero-copy `Bun.file()` static file and Single-Page Application (SPA) middleware for `@sunxjs/http`. Uses OS `sendfile` with zero JS buffer copying, path traversal & symlink protection, `304` conditional caching, and `206` byte-range streaming.

## Installation

```bash
bun add @sunxjs/http-static
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./public",
      spa: true,
      maxAge: 3600,
    }),
  ],
});
```
