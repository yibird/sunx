# CSRF 防护 (`@sunxjs/http-csrf`)

`@sunxjs/http-csrf` 是与 Cookie 认证配套的现代 CSRF 防护中间件：结合浏览器 Fetch Metadata（`Sec-Fetch-Site`）与 `Origin` / `Referer` 来源校验，并可选启用无状态双提交 Cookie（`timingSafeEqual` 恒定时间比对）。校验失败时抛出 `ForbiddenError`（`403`）。

## 安装

```bash
bun add @sunxjs/http-csrf
```

## API

### `csrf(options?: CsrfOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `safeMethods` | `readonly string[]` | `["GET", "HEAD", "OPTIONS"]` | 视为安全（免拦截）的 HTTP 方法 |
| `trustedOrigins` | `readonly (string \| RegExp)[]` | `[]` | 额外信任的跨站来源白名单（字符串或正则） |
| `allowSameSite` | `boolean` | `false` | 是否放行 `Sec-Fetch-Site: same-site`（同站不同子域请求） |
| `requireOrigin` | `boolean` | 未启用 `doubleSubmit` 时为 `true`，否则为 `false` | 缺少 `Sec-Fetch-Site`、`Origin` 与 `Referer` 时是否拒绝 |
| `doubleSubmit` | `boolean \| CsrfDoubleSubmitOptions` | `undefined` | 启用无状态双提交 Cookie：安全方法自动下发 32 字节随机令牌，变更方法校验 Cookie 与请求头恒定时间一致 |
| `skip` | `(ctx: HttpContext) => boolean \| Promise<boolean>` | `undefined` | 返回 `true` 时跳过检查（如 Webhook 回调） |
| `message` | `string` | `"CSRF validation failed"` | 校验失败时 `ForbiddenError` 的错误消息 |

### `CsrfDoubleSubmitOptions`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `cookieName` | `string` | `"csrf-token"` | 下发随机 CSRF 令牌的 Cookie 名称（非空） |
| `headerName` | `string` | `"x-csrf-token"` | 客户端变更请求携带的令牌请求头名称（非空） |
| `cookieOptions` | `CookieOptions` | `{ path: "/", sameSite: "lax", httpOnly: false }` | 令牌 Cookie 属性覆盖（前端需读取时保持 `httpOnly: false`） |

## 具体例子

### 基础：Fetch Metadata + Origin 白名单

```ts
import { HttpModule } from "@sunxjs/http";
import { csrf } from "@sunxjs/http-csrf";

export const http = HttpModule.forRoot({
  middleware: [
    csrf({
      trustedOrigins: ["https://app.example.com"],
      allowSameSite: false,
      skip: (ctx) => ctx.path.startsWith("/webhooks/"),
    }),
  ],
});
```

### 进阶：启用双提交 Cookie（前后端分离）

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";

export const http = HttpModule.forRoot({
  middleware: [
    cors({ origin: ["https://app.example.com"], credentials: true }),
    csrf({
      trustedOrigins: ["https://app.example.com"],
      doubleSubmit: {
        cookieName: "csrf-token",
        headerName: "x-csrf-token",
        cookieOptions: {
          path: "/",
          secure: true,
          sameSite: "lax",
          httpOnly: false,
        },
      },
      skip: (ctx) => ctx.path.startsWith("/webhooks/") || ctx.path === "/livez",
    }),
  ],
});
```

前端在首次 `GET` 请求后会收到 `csrf-token` Cookie，后续 `POST` / `PUT` / `PATCH` / `DELETE` 请求从 Cookie 读取该值并放入 `X-CSRF-Token` 请求头即可通过校验。
