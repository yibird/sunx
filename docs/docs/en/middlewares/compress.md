# Compression (`@sunxjs/http-compress`)

`@sunxjs/http-compress` provides HTTP response compression (`zstd`, `br`, `gzip`, `deflate`) powered by Bun 1.5 native compression APIs (`Bun.zstdCompressSync`, `Bun.gzipSync`, `Bun.deflateSync`, `brotliCompressSync`, and streaming `CompressionStream`) with RFC 9110 `Accept-Encoding` negotiation, `Vary: Accept-Encoding`, and strong-to-weak `ETag` conversion.

Marked `sync: true`: requests without `Accept-Encoding`, below `threshold`, or with non-compressible content types keep zero-Promise synchronous return.

## Installation

```bash
bun add @sunxjs/http-compress
```

## API

### `compress(options?: CompressOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `encodings` | `readonly CompressionEncoding[]` | `["zstd", "br", "gzip", "deflate"]` | Server-supported encodings in priority order |
| `threshold` | `number` | `1024` | Minimum response size in bytes to compress |
| `level` | `number` | `undefined` | Compression level (`zstd` 1–22, `br` 0–11, `gzip`/`deflate` 0–9) |
| `filter` | `(contentType: string, res: Response, ctx: HttpContext) => boolean` | `defaultCompressFilter` | Custom compressibility predicate |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | Skip compression when returning `true` |

### Helpers

- `defaultCompressFilter(contentType: string): boolean`
- `negotiateEncoding(header: string | null, supported: readonly CompressionEncoding[]): CompressionEncoding | undefined`

## Examples

### Basic: Default Compression

```ts
import { HttpModule } from "@sunxjs/http";
import { compress } from "@sunxjs/http-compress";

export const http = HttpModule.forRoot({
  middleware: [compress()],
});
```

### Advanced: Custom Priority, Threshold & Filter

```ts
import { HttpModule } from "@sunxjs/http";
import { compress, defaultCompressFilter } from "@sunxjs/http-compress";

export const http = HttpModule.forRoot({
  middleware: [
    compress({
      encodings: ["zstd", "br", "gzip"],
      threshold: 2048,
      level: 4,
      filter: (ct, _res, ctx) =>
        ctx.path.startsWith("/downloads/") ? false : defaultCompressFilter(ct),
      skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
    }),
  ],
});
```
