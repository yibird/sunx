# @sunxjs/http-webhook

Zero-dependency `timingSafeEqual` inbound webhook signature verification middleware for `@sunxjs/http`. Verifies signatures against the exact raw request body bytes, supports multi-secret key rotation, enforces replay-attack timestamp windows, exposes `ctx.webhook`, and preserves downstream route `body` Schema validation.

## Installation

```bash
bun add @sunxjs/http-webhook
```

## Usage

```ts
import { Controller, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import { webhook } from "@sunxjs/http-webhook";

@Controller("/webhooks")
class WebhookController {
  @Post("/stripe")
  handle(ctx: HttpContext) {
    const event = ctx.webhook!.json<{ type: string }>();
    return { received: true, type: event.type };
  }
}

HttpModule.forRoot({
  controllers: [WebhookController],
  middleware: [
    webhook({
      preset: "stripe",
      secret: [process.env.STRIPE_WEBHOOK_SECRET_NEW!, process.env.STRIPE_WEBHOOK_SECRET_OLD!],
      toleranceSec: 300,
    }),
  ],
});
```
