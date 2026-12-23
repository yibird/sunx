# MessagePack 编解码 (`@sunxjs/http-msgpack`)

`@sunxjs/http-msgpack` 自动解码入站 `Content-Type: application/msgpack`（兼容 `application/x-msgpack`、`application/vnd.msgpack`）负载并通过 `ctx.setParsedBody()` 无缝注入下游路由 Schema 校验；同时在客户端发送 `Accept: application/msgpack` 时透明将 JSON 响应转码为紧凑的二进制 MessagePack 并附加 `Vary: Accept`。

标记 `sync: true`：标准 JSON / HTML / 文本请求直接同步透传，**零 `Promise` 开销**。

## 安装

```bash
bun add @sunxjs/http-msgpack
```

## API

### `msgpack(options?: MsgpackOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxBytes` | `number` | `5_242_880`（5 MiB） | 入站 MessagePack 请求体最大字节数（正整数） |
| `maxDepth` | `number` | `64` | 解码最大嵌套深度（防止恶意深度递归） |
| `maxCollectionLength` | `number` | `100_000` | 单个数组或 Map 最大元素数（防止 OOM） |
| `contentType` | `string` | `"application/msgpack"` | 出站响应使用的 `Content-Type` |

### 导出编解码函数

- `encodeMsgpack(value: unknown): Uint8Array`
- `decodeMsgpack(bytes: Uint8Array, options?: MsgpackDecodeOptions): unknown`（`MsgpackDecodeOptions` 包含 `maxDepth?` 与 `maxCollectionLength?`）

## 具体例子

### 基础：为 API 透明启用 MessagePack

```ts
import { HttpModule } from "@sunxjs/http";
import { msgpack } from "@sunxjs/http-msgpack";

export const http = HttpModule.forRoot({
  middleware: [
    msgpack({
      maxBytes: 2 * 1024 * 1024,
      maxDepth: 32,
      maxCollectionLength: 50_000,
    }),
  ],
});
```

### 进阶：客户端使用 `encodeMsgpack` / `decodeMsgpack` 通信

```ts
import { decodeMsgpack, encodeMsgpack } from "@sunxjs/http-msgpack";

const body = encodeMsgpack({ event: "metric.batch", values: [1, 2, 3, 4] });
const res = await app.inject({
  method: "POST",
  url: "/events",
  headers: {
    "content-type": "application/msgpack",
    accept: "application/msgpack",
  },
  body,
});

const decoded = decodeMsgpack(new Uint8Array(await res.arrayBuffer()));
console.log(decoded);
// 示例输出：{ ok: true, received: { event: "metric.batch", values: [1, 2, 3, 4] } }
// 若 Accept 不含 application/msgpack，中间件不会将响应体改写为 MessagePack
```
