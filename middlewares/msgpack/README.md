# @sunxjs/http-msgpack

Zero-dependency MessagePack payload decoding (`Content-Type: application/msgpack`) and content-negotiation (`Accept: application/msgpack`) middleware for `@sunxjs/http`, with **zero Promise overhead** on standard JSON requests.

## Installation

```bash
bun add @sunxjs/http-msgpack
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { decodeMsgpack, encodeMsgpack, msgpack } from "@sunxjs/http-msgpack";

HttpModule.forRoot({
  middleware: [msgpack()],
});
```
