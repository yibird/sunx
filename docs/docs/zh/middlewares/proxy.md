# 反向代理与网关 (`@sunxjs/http-proxy`)

`@sunxjs/http-proxy` 提供由 **Bun 原生 `fetch()`** 驱动的零依赖、零缓冲流式 HTTP 反向代理与 API 网关中间件：

- **零缓冲双向流**：直接将 `ctx.request.body` 流向上游并将 `upstreamRes.body` 流回客户端（自动开启 `decompress: false`，直通上游 `gzip` / `br` / `zstd` 原始压缩字节，零解压/重压缩开销）。
- **RFC 9110 §7.6.1 逐跳头净化**：双向剥离标准逐跳头（`Connection`、`Keep-Alive`、`Transfer-Encoding`、`TE`、`Trailer`、`Upgrade` 等）以及 `Connection` 中动态提名的私有头，并在剥离后才写入 `X-Forwarded-*`，彻底防御 `Connection: X-Forwarded-For` 头走私攻击。
- **网关超时与错误映射**：强制执行上游响应超时（`504 Gateway Timeout`），上游不可达统一映射为 `502 Bad Gateway`。
- **SSRF 目标源锁定**：启动期锁定允许的上游 `Origin` 白名单（动态 `target` 必填 `allowedOrigins`），禁止内嵌凭据、非 HTTP(S) 协议、路径越源重写，并采用 `redirect: "manual"` 杜绝服务端跟随重定向引发的 SSRF，同时自动将上游内部源的 `Location` 重写回网关外部地址。
- **零 Promise 本地透传**：标记 `sync: true`，未命中 `prefix` 或被 `skip` 跳过的本地路由保持零 `Promise` 同步快速路径。

## 安装

```bash
bun add @sunxjs/http-proxy
```

## API

### `proxy(options: ProxyOptions): HttpMiddleware`（别名：`reverseProxy`）

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `target` | `string \| URL \| (ctx) => string \| URL \| Promise<string \| URL>`（必填） | — | 上游目标服务地址或动态路由函数 |
| `allowedOrigins` | `readonly string[]` | 静态 `target` 自动取其 `origin` | 允许的上游 `Origin` 白名单（动态 `target` 模式下必填） |
| `prefix` | `string` | `"/"` | 仅代理匹配该路径前缀的请求 |
| `stripPrefix` | `boolean` | `false` | 转发至上游前是否剥离 `prefix`（剥离时自动附加 `X-Forwarded-Prefix`） |
| `rewrite` | `(path: string, ctx: HttpContext) => string` | `undefined` | 重写上游路径（可含查询串，禁止改变协议或目标源） |
| `timeoutMs` | `number` | `30_000` | 上游超时时间（毫秒；超时抛出 `504 Gateway Timeout`，`0` 禁用） |
| `xfwd` | `boolean` | `true` | 是否附加 `X-Forwarded-For` / `Proto` / `Host` / `Port` |
| `trustProxyChain` | `boolean` | `false` | 是否信任并追加客户端传入的 `X-Forwarded-*` 链 |
| `changeOrigin` | `boolean` | `true` | 是否将上游 `Host` 头替换为目标源主机 |
| `rewriteLocation` | `boolean` | `true` | 是否将上游 `3xx` `Location` 中的内部源重写回网关地址 |
| `headers` | `Record<string, string \| null> \| (ctx) => ...` | `undefined` | 覆盖或删除（传 `null`）转发给上游的请求头 |
| `responseHeaders` | `Record<string, string \| null> \| (res, ctx) => ...` | `undefined` | 覆盖或删除（传 `null`）返回给客户端的响应头 |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | 返回 `true` 时跳过代理并同步执行下游本地路由 |

## 具体例子

### 基础：按路径前缀挂载微服务反向代理

```ts
import { HttpModule } from "@sunxjs/http";
import { proxy } from "@sunxjs/http-proxy";

export const http = HttpModule.forRoot({
  server: { trustedProxies: 1 },
  middleware: [
    proxy({
      prefix: "/api/orders",
      stripPrefix: true,
      target: "http://orders.internal:4002",
      timeoutMs: 10_000,
      headers: {
        "x-internal-gateway": "sunx-edge",
      },
    }),
  ],
});
```

### 进阶：带 SSRF 源锁定的动态多租户 API 网关

```ts
import { proxy } from "@sunxjs/http-proxy";

const tenantGateway = proxy({
  prefix: "/v1/tenants",
  stripPrefix: true,
  // 动态路由强制校验目标源必须落在白名单内，防止客户端请求头诱导 SSRF
  allowedOrigins: [
    "http://tenant-eu.internal:5001",
    "http://tenant-us.internal:5001",
  ],
  target: (ctx) =>
    ctx.headers.get("x-region") === "eu"
      ? "http://tenant-eu.internal:5001"
      : "http://tenant-us.internal:5001",
  timeoutMs: 5_000,
});
```
