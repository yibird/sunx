# CORS 跨域 (`@sunxjs/http-cors`)

`@sunxjs/http-cors` 提供完整的 CORS 响应头与 `OPTIONS` 预检请求处理，支持静态白名单、正则、混合数组、动态异步判定函数、`credentials` 自动回显 `Origin` 与 `Vary: Origin`、以及 WICG Private Network Access。当 `origin: "*"` 且 `credentials: false` 时自动启用零开销通配快速路径。

由于未匹配路由同样会经过全局中间件管线，只需全局挂载 `cors()` 即可自动短路 `OPTIONS` 预检请求，无需手动声明 `@Options` 路由。

## 安装

```bash
bun add @sunxjs/http-cors
```

## API

### `cors(options?: CorsOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `origin` | `CorsOriginOption` | `"*"` | 允许来源；`credentials: true` 且 `origin: "*"` 时自动回显请求 `Origin` 并附加 `Vary: Origin` |
| `methods` | `readonly string[] \| string` | `"GET, HEAD, PUT, PATCH, POST, DELETE"`（也可传数组） | 预检响应 `Access-Control-Allow-Methods` |
| `allowedHeaders` | `readonly string[] \| string` | 回显请求头 | 省略时自动回显 `Access-Control-Request-Headers` 并追加 `Vary` |
| `exposedHeaders` | `readonly string[] \| string` | `undefined` | 响应头 `Access-Control-Expose-Headers` |
| `credentials` | `boolean` | `false` | 是否下发 `Access-Control-Allow-Credentials: true` |
| `allowPrivateNetwork` | `boolean` | `false` | 响应 `Access-Control-Request-Private-Network: true` 预检并下发 `Access-Control-Allow-Private-Network: true` |
| `maxAge` | `number` | `undefined` | 预检缓存秒数（非负整数） |
| `optionsSuccessStatus` | `number` | `204` | 预检响应状态码（200–299 整数） |
| `preflightContinue` | `boolean` | `false` | 为 `true` 时预检请求继续交由下游中间件/路由处理 |

`CorsOriginOption` 支持以下类型：

```ts
type CorsOriginOption =
  | boolean
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | ((
      origin: string,
      ctx: HttpContext,
    ) => boolean | string | null | undefined | Promise<boolean | string | null | undefined>);
```

传入未知选项键、非法 `maxAge` 或非 2xx `optionsSuccessStatus` 时，启动期立即抛出 `HttpDefinitionError`。

## 具体例子

### 基础：静态与正则白名单

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

export const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: [
        "https://app.example.com",
        /^https:\/\/[a-z0-9-]+\.preview\.example\.com$/,
      ],
      credentials: true,
      exposedHeaders: ["x-request-id", "ratelimit-remaining"],
      maxAge: 86_400,
    }),
  ],
});
```

预检请求（`OPTIONS` + `Origin: https://app.example.com`）响应示例：

```http
HTTP/1.1 204 No Content
access-control-allow-origin: https://app.example.com
access-control-allow-credentials: true
access-control-allow-methods: GET, HEAD, PUT, PATCH, POST, DELETE
access-control-expose-headers: x-request-id, ratelimit-remaining
access-control-max-age: 86400
vary: Origin
```

### 进阶：异步动态来源校验（按数据库/租户域名放行）

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

const allowedTenantOrigins = new Set(["https://acme.example.com", "https://beta.example.com"]);

export const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: async (origin, _ctx) => {
        return allowedTenantOrigins.has(origin);
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      allowedHeaders: ["content-type", "authorization", "x-tenant-id"],
      allowPrivateNetwork: true,
    }),
  ],
});
```
