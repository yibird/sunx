# Webhook 验签 (`@sunxjs/http-webhook`)

`@sunxjs/http-webhook` 使用 `node:crypto` 的 `timingSafeEqual` 对完全一致的原始请求体字节验证入站 Webhook 签名，支持多密钥无缝轮换（无短路时序泄漏）、防重放时间戳窗口校验（默认 ±300 秒），并通过 `ctx.webhook` 暴露验签结果，同时调用 `ctx.setRawBody()` 保持下游路由 `body` Schema 校验完整可用。

内置 `"hmac"`、`"standard"`（Standard Webhooks / Svix）、`"stripe"` 与 `"github"` 四种协议预设。验签失败统一抛出 `UnauthorizedError`（`401`），超体量抛出 `HttpError(413)`。

## 安装

```bash
bun add @sunxjs/http-webhook
```

## API

### `webhook(options: WebhookOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `secret` | `WebhookSecret \| readonly WebhookSecret[]`（必填） | — | 单个密钥或按新到旧排列的轮换密钥列表（`string \| Uint8Array`） |
| `preset` | `"hmac" \| "standard" \| "stripe" \| "github"` | `"hmac"` | 签名协议预设 |
| `algorithm` | `"sha256" \| "sha512"` | `"sha256"` | HMAC 哈希算法 |
| `encoding` | `"hex" \| "base64" \| "base64url"` | `"standard"` 为 `"base64"`，其余 `"hex"` | 摘要编码格式 |
| `signatureHeader` | `string` | 随预设（见下表） | 自定义签名请求头名 |
| `timestampHeader` | `string \| false` | 随预设（见下表） | 自定义时间戳请求头名；传 `false` 禁用时间戳检查 |
| `idHeader` | `string \| false` | 随预设（见下表） | 自定义投递/消息 ID 请求头名 |
| `toleranceSec` | `number` | `300` | 最大时间戳偏差秒数（传 `0` 跳过窗口判断） |
| `maxBytes` | `number` | `5_242_880`（5 MiB） | 最大原始请求体字节数（正整数） |
| `now` | `() => number` | `Date.now` | 可选时钟函数（毫秒），便于确定性单测 |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | 返回 `true` 时跳过验签 |

#### 预设默认请求头

| 预设 | `signatureHeader` | `timestampHeader` | `idHeader` |
| --- | --- | --- | --- |
| `"hmac"`（默认） | `x-webhook-signature` | `x-webhook-timestamp` | `x-webhook-id` |
| `"standard"` | `webhook-signature` | `webhook-timestamp` | `webhook-id` |
| `"stripe"` | `stripe-signature` | `false`（内置于签名头） | `false` |
| `"github"` | `x-hub-signature-256` | `false` | `x-github-delivery` |

### 导出工具与上下文

- **`getWebhook(ctx: HttpContext): WebhookContext | undefined`**：等价于直接读取 `ctx.webhook`。
- **`WebhookContext`**：包含 `verified`（恒 `true`）、`rawBody`、`timestamp`、`id`、`signature`、`matchedSecretIndex`、`text()`、`json<T>()`。
- **`signWebhookPayload(input: SignWebhookInput): SignedWebhookResult`**：生成与各预设完全匹配的签名与请求头，适合测试夹具与出站 Webhook 投递。

## 具体例子

### 基础：Stripe Webhook 验签（含密钥轮换）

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

验签通过后返回示例：`{ "ok": true, "eventId": "evt_123", "keyIndex": 0 }`（命中 `secret[0]`）；签名不匹配或超过 `toleranceSec` 时返回 HTTP `401`。

### 进阶：测试中使用 `signWebhookPayload()` 构造合法请求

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
