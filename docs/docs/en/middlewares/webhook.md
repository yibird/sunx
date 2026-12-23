# Webhook Verification (`@sunxjs/http-webhook`)

`@sunxjs/http-webhook` verifies inbound webhook signatures against the exact raw request body bytes using `timingSafeEqual`. It supports multi-secret key rotation, replay-attack timestamp tolerance windows (default ±300s), exposes `ctx.webhook`, and calls `ctx.setRawBody()` so downstream `body` schema validation keeps working seamlessly.

Built-in presets: `"hmac"`, `"standard"` (Standard Webhooks / Svix), `"stripe"`, and `"github"`.

## Installation

```bash
bun add @sunxjs/http-webhook
```

## API

### `webhook(options: WebhookOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `secret` | `WebhookSecret \| readonly WebhookSecret[]` (required) | — | Single secret or newest-first rotation array |
| `preset` | `"hmac" \| "standard" \| "stripe" \| "github"` | `"hmac"` | Signature protocol preset |
| `algorithm` | `"sha256" \| "sha512"` | `"sha256"` | HMAC hash algorithm |
| `encoding` | `"hex" \| "base64" \| "base64url"` | `"base64"` for `standard`, else `"hex"` | Digest encoding |
| `signatureHeader` | `string` | Per preset | Custom signature header name |
| `timestampHeader` | `string \| false` | Per preset | Custom timestamp header; `false` disables check |
| `idHeader` | `string \| false` | Per preset | Custom delivery/message ID header |
| `toleranceSec` | `number` | `300` | Maximum timestamp skew in seconds (`0` disables window check) |
| `maxBytes` | `number` | `5_242_880` (5 MiB) | Maximum raw body bytes |
| `now` | `() => number` | `Date.now` | Custom clock function (ms) for deterministic tests |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | Skip verification when returning `true` |

### Helpers & Context

- **`getWebhook(ctx: HttpContext): WebhookContext | undefined`**: Same as reading `ctx.webhook`.
- **`signWebhookPayload(input: SignWebhookInput): SignedWebhookResult`**: Generates matching headers and signatures for test fixtures and outbound webhooks.

## Examples

### Basic: Stripe Webhook with Key Rotation

```ts
import { Controller, Middleware, Post, type RouteContext } from "@sunxjs/http";
import { getWebhook, webhook } from "@sunxjs/http-webhook";

@Controller("/webhooks")
export class BillingWebhookController {
  @Middleware(
    webhook({
      preset: "stripe",
      secret: [process.env.STRIPE_WEBHOOK_CURRENT!, process.env.STRIPE_WEBHOOK_PREVIOUS!],
      toleranceSec: 300,
    }),
  )
  @Post("/stripe")
  handleStripe(ctx: RouteContext) {
    const wh = getWebhook(ctx)!;
    const event = wh.json<{ id: string; type: string }>();
    return { ok: true, eventId: event.id, keyIndex: wh.matchedSecretIndex };
  }
}
```

Example response on valid signature: `{ "ok": true, "eventId": "evt_123", "keyIndex": 0 }`; returns HTTP `401` on invalid signature or expired timestamp.

### Advanced: Sign Test Requests with `signWebhookPayload()`

```ts
import { signWebhookPayload } from "@sunxjs/http-webhook";

const payload = JSON.stringify({ event: "invoice.paid", amount: 4200 });
const signed = signWebhookPayload({
  preset: "standard",
  secret: "whsec_c2VjcmV0LWtleS1mb3ItdGVzdGluZw==",
  payload,
  id: "msg_001",
});

const res = await app.inject({
  method: "POST",
  url: "/webhooks/events",
  headers: { "content-type": "application/json", ...signed.headers },
  body: payload,
});
```
