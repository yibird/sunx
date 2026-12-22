# 请求体限制 (`@sunxjs/http-body-limit`)

`@sunxjs/http-body-limit` 提供全局或路由级请求体大小上限保护。中间件优先依据传输层预捕获的 `Content-Length` 零读取快拒；对 `chunked` 或缺少 `Content-Length` 的请求则克隆流进行有界字节计数，**绝不消费原始 `ctx.request`**，完全兼容下游 Schema 校验与处理器读取。超限时抛出 `HttpError(413)`。

## 安装

```bash
bun add @sunxjs/http-body-limit
```

## API

### `bodyLimit(options: BodyLimitOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxBytes` | `number`（必填） | — | 允许的最大请求体字节数（正整数） |
| `message` | `string` | `"Request body exceeds limit"` | 超限时返回 `413 Content Too Large` 的错误消息 |

传入未知选项键或非正整数 `maxBytes` 时抛出 `HttpDefinitionError`。

## 具体例子

### 基础：全局 1 MiB 请求体上限

```ts
import { HttpModule } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";

export const http = HttpModule.forRoot({
  middleware: [
    bodyLimit({ maxBytes: 1024 * 1024 }),
  ],
});
```

### 进阶：对特定接口收紧限制

```ts
import { Controller, Middleware, Post, type RouteContext } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";

@Controller("/webhooks")
export class WebhookController {
  @Middleware(bodyLimit({ maxBytes: 256 * 1024, message: "Webhook 负载不得超过 256 KiB" }))
  @Post("/notify")
  async notify(ctx: RouteContext) {
    const payload = await ctx.request.json();
    return { received: true, payload };
  }
}
```
