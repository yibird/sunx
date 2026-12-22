# ETag (`@sunxjs/http-etag`)

`@sunxjs/http-etag` implements RFC 9110 SHA-256 ETag generation and `If-None-Match` conditional caching for cacheable 2xx `GET`/`HEAD` responses (automatically skipping `204`, `text/event-stream`, `Cache-Control: no-store`, and oversized payloads). Matching requests receive `304 Not Modified` without body while preserving `ETag`, `Cache-Control`, `Vary`, `Last-Modified`, and `Set-Cookie`.

## Installation

```bash
bun add @sunxjs/http-etag
```

## API

### `etag(options?: EtagOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `weak` | `boolean` | `true` | Emit weak ETags (`W/"..."`) |
| `maxBytes` | `number` | `5_242_880` (5 MiB) | Maximum response body bytes to hash; larger responses skip buffering |

## Examples

### Basic: Enable Weak ETags Globally

```ts
import { HttpModule } from "@sunxjs/http";
import { etag } from "@sunxjs/http-etag";

export const http = HttpModule.forRoot({
  middleware: [etag()],
});
```

### Advanced: Strong ETags with Custom Size Cap

```ts
import { HttpModule } from "@sunxjs/http";
import { etag } from "@sunxjs/http-etag";

export const http = HttpModule.forRoot({
  middleware: [
    etag({
      weak: false,
      maxBytes: 2 * 1024 * 1024,
    }),
  ],
});
```
