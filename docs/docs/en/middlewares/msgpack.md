# MessagePack (`@sunxjs/http-msgpack`)

`@sunxjs/http-msgpack` transparently decodes inbound `Content-Type: application/msgpack` payloads (plus `application/x-msgpack` and `application/vnd.msgpack`) into downstream schema-validated `input.body`, and transcodes JSON responses to compact `application/msgpack` when clients send `Accept: application/msgpack`.

Marked `sync: true`: standard JSON/HTML/text requests incur **zero Promise overhead**.

## Installation

```bash
bun add @sunxjs/http-msgpack
```

## API

### `msgpack(options?: MsgpackOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxBytes` | `number` | `5_242_880` (5 MiB) | Maximum inbound MessagePack payload size |
| `maxDepth` | `number` | `64` | Maximum nesting depth when decoding |
| `maxCollectionLength` | `number` | `100_000` | Maximum items per array or map |
| `contentType` | `string` | `"application/msgpack"` | Outbound `Content-Type` header |

### Codec Helpers

- `encodeMsgpack(value: unknown): Uint8Array`
- `decodeMsgpack(bytes: Uint8Array, options?: MsgpackDecodeOptions): unknown`

## Examples

### Basic: Enable MessagePack Globally

```ts
import { HttpModule } from "@sunxjs/http";
import { msgpack } from "@sunxjs/http-msgpack";

export const http = HttpModule.forRoot({
  middleware: [
    msgpack({ maxBytes: 2 * 1024 * 1024, maxDepth: 32, maxCollectionLength: 50_000 }),
  ],
});
```

### Advanced: Client Encoding / Decoding with `app.inject()`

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
```
