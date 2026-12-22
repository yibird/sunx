# Helmet 安全头 (`@sunxjs/http-helmet`)

`@sunxjs/http-helmet` 在启动期预计算静态安全响应头表，仅在响应尚未设置同名头时补齐对应策略（不覆盖业务路由显式设置的值），热路径零字符串拼接开销。同时导出兼容别名 `securityHeaders`。

## 安装

```bash
bun add @sunxjs/http-helmet
```

## API

### `helmet(options?: HelmetOptions): HttpMiddleware`

别名为 `securityHeaders`（类型别名 `SecurityHeadersOptions = HelmetOptions`）。任意默认项传 `false` 即可禁用。

| 选项 | 对应响应头 | 类型 | 默认值 |
| --- | --- | --- | --- |
| `contentTypeOptions` | `X-Content-Type-Options` | `string \| false` | `"nosniff"` |
| `frameOptions` | `X-Frame-Options` | `"DENY" \| "SAMEORIGIN" \| string \| false` | `"DENY"` |
| `referrerPolicy` | `Referrer-Policy` | `string \| false` | `"no-referrer"` |
| `crossOriginOpenerPolicy` | `Cross-Origin-Opener-Policy` | `string \| false` | `"same-origin"` |
| `crossOriginResourcePolicy` | `Cross-Origin-Resource-Policy` | `string \| false` | 未设置 |
| `hsts` | `Strict-Transport-Security` | `boolean \| string \| HstsOptions` | 未设置（`true` 输出 `max-age=31536000; includeSubDomains`） |
| `csp` | `Content-Security-Policy` | `string \| false` | 未设置 |
| `permissionsPolicy` | `Permissions-Policy` | `string \| false` | 未设置 |

### `HstsOptions`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxAge` | `number` | `31_536_000` | HSTS 有效期（非负整数秒） |
| `includeSubDomains` | `boolean` | `true` | 是否追加 `includeSubDomains` |
| `preload` | `boolean` | `false` | 是否追加 `preload` |

## 具体例子

### 基础：使用默认安全基线

```ts
import { HttpModule } from "@sunxjs/http";
import { helmet } from "@sunxjs/http-helmet";

export const http = HttpModule.forRoot({
  middleware: [helmet()],
});
```

### 进阶：生产 HTTPS 全量策略

```ts
import { HttpModule } from "@sunxjs/http";
import { helmet } from "@sunxjs/http-helmet";

export const http = HttpModule.forRoot({
  middleware: [
    helmet({
      hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
      csp: "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'",
      frameOptions: "SAMEORIGIN",
      crossOriginResourcePolicy: "same-site",
      permissionsPolicy: "camera=(), microphone=(), geolocation=()",
    }),
  ],
});
```
