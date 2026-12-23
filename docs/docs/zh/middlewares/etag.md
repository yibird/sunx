# ETag 缓存协商 (`@sunxjs/http-etag`)

`@sunxjs/http-etag` 遵循 RFC 9110，使用 `Bun.CryptoHasher("sha256")` 为 `GET` / `HEAD` 的 2xx 可缓存响应计算确定性 ETag（自动跳过 `204`、`text/event-stream`、`Cache-Control: no-store` 与超限响应体）。命中 `If-None-Match` 时直接返回 `304 Not Modified`，剥离响应体并保留 `ETag`、`Cache-Control`、`Vary`、`Last-Modified` 与 `Set-Cookie` 等关键头。

## 安装

```bash
bun add @sunxjs/http-etag
```

## API

### `etag(options?: EtagOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `weak` | `boolean` | `true` | 是否生成弱 ETag（`W/"..."`） |
| `maxBytes` | `number` | `5_242_880`（5 MiB） | 计算哈希的最大响应体字节数（正整数），超限自动跳过不缓冲 |

若下游响应已经自带 `ETag` 头，中间件不会重新计算哈希，直接执行 `If-None-Match` 条件协商。

## 具体例子

### 基础：全局启用弱 ETag

```ts
import { HttpModule } from "@sunxjs/http";
import { etag } from "@sunxjs/http-etag";

export const http = HttpModule.forRoot({
  middleware: [etag()],
});
```

条件协商响应示例：

```http
# 首次 GET
HTTP/1.1 200 OK
etag: W/"13-4b825dc642cb6eb9a060e54bf8d69288"
content-type: application/json

# 再次 GET 并携带 If-None-Match: W/"13-4b825dc642cb6eb9a060e54bf8d69288"
HTTP/1.1 304 Not Modified
etag: W/"13-4b825dc642cb6eb9a060e54bf8d69288"
```

### 进阶：自定义强 ETag 与字节上限

```ts
import { HttpModule } from "@sunxjs/http";
import { etag } from "@sunxjs/http-etag";

export const http = HttpModule.forRoot({
  middleware: [
    etag({
      weak: false,
      maxBytes: 2 * 1024 * 1024, // 超过 2 MiB 的响应跳过哈希计算
    }),
  ],
});
```
