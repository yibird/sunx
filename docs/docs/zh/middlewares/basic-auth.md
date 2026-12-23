# Basic Auth（基本身份验证）

`@sunxjs/http-basic-auth` 是零第三方依赖的 RFC 7617 HTTP Basic 身份验证中间件，专为保护**内部运维端点**、**Prometheus `/metrics` 指标抓取**以及**预发布（Staging）预览环境**而设计。所有静态凭据在启动期通过 SHA-256 预哈希，并在每次请求时对全部候选凭据（包括未知用户名）执行无短路 `timingSafeEqual` 恒定时间比对，彻底防止基于时序侧信道的用户枚举。

## 安装

```bash
bun add @sunxjs/http-basic-auth
```

## 快速上手

### 保护 `/metrics` 或内部管理控制器

```ts
import { Controller, Get, Middleware, type HttpContext } from "@sunxjs/http";
import { basicAuth, getBasicAuthUser } from "@sunxjs/http-basic-auth";

@Controller("/internal")
@Middleware(
  basicAuth({
    username: "prometheus",
    password: process.env.METRICS_PASSWORD!,
    realm: "Prometheus Metrics",
  }),
)
export class InternalMetricsController {
  @Get("/metrics")
  scrape(ctx: HttpContext) {
    const scraper = ctx.basicAuthUser ?? getBasicAuthUser(ctx);
    return `# authenticated_scraper="${scraper}"\nprocess_up 1\n`;
  }
}
```

未认证或凭据错误时的响应示例：

```http
HTTP/1.1 401 Unauthorized
www-authenticate: Basic realm="Prometheus Metrics", charset="UTF-8"
cache-control: no-store
content-type: application/json

{"statusCode":401,"message":"Unauthorized"}
```

### 保护预发布预览环境（多静态账号 + 探针豁免）

```ts
import { HttpModule } from "@sunxjs/http";
import { basicAuth } from "@sunxjs/http-basic-auth";

export const http = HttpModule.forRoot({
  middleware: [
    basicAuth({
      realm: "Staging Preview",
      users: {
        pm_alice: process.env.STAGING_ALICE_PASS!,
        qa_runner: process.env.STAGING_QA_PASS!,
      },
      skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
    }),
  ],
});
```

## 安全特性与性能设计

1. **启动期 SHA-256 预哈希**：启动时使用 `Bun.CryptoHasher("sha256")` 将每个静态用户名与密码预先哈希为定长 32 字节 `Uint8Array` 摘要，不在内存中驻留明文密码，并在启动期拒绝含 `:`（RFC 7617 禁止用户名包含冒号）、空密码或注入控制字符的非法配置。
2. **防用户枚举恒定时间比对**：每次请求均对入站候选用户名与候选密码分别计算 32 字节 SHA-256，并对所有已配置账号完整执行**无 `&&` 短路**的 `timingSafeEqual(userHash)` + `timingSafeEqual(passHash)`——无论提交的是未知用户名、格式错误的凭据还是错误密码，执行的密码学工作量完全一致。
3. **标准挑战头与防缓存**：未认证请求返回 `401 Unauthorized`，并附带 `WWW-Authenticate: Basic realm="...", charset="UTF-8"` 与 `Cache-Control: no-store`。
4. **零 `Promise` 同步快速路径（`sync: true`）**：验证成功与拒绝全程同步执行，零 `Promise` 开销，并通过 `ctx.basicAuthUser`（及 `getBasicAuthUser(ctx)`）向下游暴露已认证用户名。

## API

### `basicAuth(options: BasicAuthOptions): HttpMiddleware`

### `getBasicAuthUser(ctx: HttpContext): string | undefined`

返回通过验证的用户名（等价于 `ctx.basicAuthUser`）。

#### `BasicAuthOptions`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `users` | `Record<string, string> \| readonly BasicAuthCredential[]` | — | 多账号静态凭据表（与 `username` / `password` 互斥） |
| `username` | `string` | — | 单账号简写用户名（须与 `password` 同时提供） |
| `password` | `string` | — | 单账号简写密码（须与 `username` 同时提供） |
| `realm` | `string` | `"Restricted"` | `WWW-Authenticate` 中的保护域名称（启动期校验禁止控制字符与引号/反斜杠注入） |
| `maxHeaderBytes` | `number` | `8_192` | 允许的最大 `Authorization` 头长度，阻断超大 Base64 负载哈希 DoS |
| `message` | `string` | `"Unauthorized"` | `401` 错误消息 |
| `skip` | `(ctx: HttpContext) => boolean` | — | 按请求豁免 Basic Auth 的谓词 |
| `onUnauthorized` | `(ctx: HttpContext, wwwAuthenticate: string) => Response \| Promise<Response>` | — | 自定义 `401` 响应工厂 |
