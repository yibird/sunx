# 健康检查 (`@sunxjs/http-health`)

`@sunxjs/http-health` 是面向 Kubernetes / 容器编排的探针中间件，响应 `GET` 与 `HEAD` 请求并固定附加 `Cache-Control: no-store`：

- **`livenessPath`（默认 `"/livez"`）**：始终返回 `200 {"status":"ok"}`，通过 `drainExemptPaths` 被 `HttpServer` 自动识别并在优雅排空（`draining`）期豁免，避免 kubelet 误杀容器。
- **`readinessPath`（默认 `"/readyz"`）**：并发执行全部 `checks` 并受单项 `timeoutMs` 限制；全部通过返回 `200`，任一返回 `false`、抛错或超时返回 `503` 与明细；在 `draining` 期由排空门控直接返回 `503`，触发负载均衡迅速摘流。

## 安装

```bash
bun add @sunxjs/http-health
```

## API

### `health(options?: HealthOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `livenessPath` | `string \| false` | `"/livez"` | 存活探针路径；传 `false` 禁用 |
| `readinessPath` | `string \| false` | `"/readyz"` | 就绪探针路径；传 `false` 禁用 |
| `checks` | `Readonly<Record<string, HealthCheckFn>>` | `{}` | 并发执行的就绪检查集合 |
| `timeoutMs` | `number` | `5_000` | 单项检查超时上限（正有限毫秒数） |

`HealthCheckFn` 签名：`() => void | boolean | Promise<void | boolean>`。

## 具体例子

### 基础：默认 `/livez` 与 `/readyz`

```ts
import { HttpModule } from "@sunxjs/http";
import { health } from "@sunxjs/http-health";

export const http = HttpModule.forRoot({
  middleware: [health()],
});
```

### 进阶：并发检查数据库与缓存依赖

```ts
import { HttpModule } from "@sunxjs/http";
import { health } from "@sunxjs/http-health";

export const http = HttpModule.forRoot({
  middleware: [
    health({
      livenessPath: "/livez",
      readinessPath: "/readyz",
      timeoutMs: 3_000,
      checks: {
        database: async () => await db.ping(),
        redis: async () => await redis.ping(),
        disk: () => true,
      },
    }),
  ],
});
```

当 `database` 正常、`redis` 返回 `false` 或超时时，`/readyz` 返回 HTTP `503`：

```json
{
  "status": "error",
  "checks": {
    "database": { "status": "ok" },
    "redis": { "status": "error", "message": "Health check returned false" },
    "disk": { "status": "ok" }
  }
}
```
