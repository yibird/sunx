# Static Files (`@sunxjs/http-static`)

`@sunxjs/http-static` serves static assets and Single-Page Applications directly from disk via `Bun.file()` (OS-level `sendfile` zero-copy), with traversal/dotfile/symlink-escape protection, `ETag` and `Last-Modified` `304` responses, `Range` (`206`/`416`) support, and SPA history fallback. Also exported as `staticFiles`.

Marked `sync: true`: hits and fallthroughs preserve the zero-Promise synchronous fast path. See [Static Files Guide](/en/web/static-files) for more patterns.

## Installation

```bash
bun add @sunxjs/http-static
```

## API

### `serveStatic(options: StaticOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `root` | `string` (required) | — | Static asset root directory on disk |
| `prefix` | `string` | `"/"` | Mounted URL prefix |
| `index` | `string \| readonly string[] \| false` | `"index.html"` | Default directory index file(s); `false` disables |
| `spa` | `boolean \| string` | `false` | SPA history fallback (`true` serves `index.html`) |
| `dotfiles` | `"ignore" \| "deny" \| "allow"` | `"ignore"` | Policy for dotfiles (`.env`, `.git`, etc.) |
| `followSymlinks` | `boolean` | `false` | Allow following symlinks (blocked by default) |
| `etag` | `boolean` | `true` | Emit weak `ETag` and handle `If-None-Match` → `304` |
| `lastModified` | `boolean` | `true` | Emit `Last-Modified` and handle `If-Modified-Since` → `304` |
| `maxAge` | `number` | `0` | `Cache-Control` `max-age` in seconds |
| `immutable` | `boolean` | `false` | Append `immutable` when `maxAge > 0` |
| `cacheControl` | `string \| ((relPath, ctx) => string \| undefined)` | From `maxAge` | Custom `Cache-Control` header or callback |
| `headers` | `Readonly<Record<string, string>>` | `undefined` | Extra headers attached to static responses |
| `fallthrough` | `boolean` | `true` | Pass misses to downstream middleware/routes |

## Examples

### Basic: Serve Public Assets

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

export const http = HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./public",
      prefix: "/assets",
      maxAge: 31_536_000,
      immutable: true,
    }),
  ],
});
```

### Advanced: SPA Hosting with Per-File Cache Control

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

export const http = HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./dist/web",
      spa: true,
      dotfiles: "deny",
      cacheControl: (relPath) =>
        relPath.endsWith(".html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
    }),
  ],
});
```
