# Body Limit (`@sunxjs/http-body-limit`)

`@sunxjs/http-body-limit` rejects oversized request bodies with `413 Content Too Large`. It fast-rejects using the pre-captured `Content-Length` snapshot and scans a cloned stream for chunked/unknown-length bodies so valid payloads remain unconsumed for downstream schema validation and handlers.

## Installation

```bash
bun add @sunxjs/http-body-limit
```

## API

### `bodyLimit(options: BodyLimitOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxBytes` | `number` (required) | — | Maximum allowed payload size in bytes (positive integer) |
| `message` | `string` | `"Request body exceeds limit"` | Error message for `413` responses |

## Examples

### Basic: Global 1 MiB Cap

```ts
import { HttpModule } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";

export const http = HttpModule.forRoot({
  middleware: [bodyLimit({ maxBytes: 1024 * 1024 })],
});
```

### Advanced: Tighter Route-Level Limit

```ts
import { Controller, Middleware, Post, type RouteContext } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";

@Controller("/webhooks")
export class WebhookController {
  @Middleware(bodyLimit({ maxBytes: 256 * 1024, message: "Webhook payload exceeds 256 KiB" }))
  @Post("/notify")
  async notify(ctx: RouteContext) {
    const payload = await ctx.request.json();
    return { received: true, payload };
  }
}
```
