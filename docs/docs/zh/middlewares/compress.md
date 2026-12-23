# 响应压缩 (`@sunxjs/http-compress`)

`@sunxjs/http-compress` 基于 Bun 1.5 内置压缩能力（`Bun.zstdCompressSync`、`Bun.gzipSync`、`Bun.deflateSync`、`brotliCompressSync` 与流式原生 `CompressionStream`），按 RFC 9110 `Accept-Encoding` 权重协商输出 `zstd` / `br` / `gzip` / `deflate`。自动追加 `Vary: Accept-Encoding`、弱化强 `ETag`、跳过 `text/event-stream`、`Cache-Control: no-transform` 与小于 `threshold` 的小响应。

标记 `sync: true`：无 `Accept-Encoding`、低于 `Content-Length` 阈值或不可压缩响应均保持零 `Promise` 同步快速路径。

## 安装

```bash
bun add @sunxjs/http-compress
```

## API

### `compress(options?: CompressOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `encodings` | `readonly CompressionEncoding[]` | `["zstd", "br", "gzip", "deflate"]` | 服务端允许并按优先级排序的编码列表 |
| `threshold` | `number` | `1024` | 触发压缩的最小响应字节数（非负整数） |
| `level` | `number` | `undefined` | 压缩级别（`zstd` 1–22、`br` 0–11、`gzip`/`deflate` 0–9） |
| `filter` | `(contentType: string, res: Response, ctx: HttpContext) => boolean` | `defaultCompressFilter` | 自定义判断响应类型是否可压缩 |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | 返回 `true` 时跳过压缩 |

### 导出工具函数

- `defaultCompressFilter(contentType: string): boolean`：默认匹配 `text/*`（排除 `text/event-stream`）、`application/json`、`+json`、`+xml`、`+text`、`+yaml`、`application/wasm`、`image/svg+xml` 等。
- `negotiateEncoding(header: string | null, supported: readonly CompressionEncoding[]): CompressionEncoding | undefined`：零正则 RFC 9110 权重协商函数。

## 具体例子

### 基础：启用默认全格式协商压缩

```ts
import { HttpModule } from "@sunxjs/http";
import { compress } from "@sunxjs/http-compress";

export const http = HttpModule.forRoot({
  middleware: [compress()],
});
```

当响应体大于 `threshold`（默认 `1024` 字节）且客户端发送 `Accept-Encoding: zstd, gzip` 时，响应示例：

```http
HTTP/1.1 200 OK
content-encoding: zstd
vary: Accept-Encoding
content-type: application/json
```

### 进阶：自定义优先级、阈值与过滤策略

```ts
import { HttpModule } from "@sunxjs/http";
import { compress, defaultCompressFilter } from "@sunxjs/http-compress";

export const http = HttpModule.forRoot({
  middleware: [
    compress({
      encodings: ["zstd", "br", "gzip"],
      threshold: 2048,
      level: 4,
      filter: (ct, res, ctx) => {
        if (ctx.path.startsWith("/downloads/")) return false;
        return defaultCompressFilter(ct);
      },
      skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
    }),
  ],
});
```
