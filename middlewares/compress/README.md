# @sunxjs/http-compress

Zero-dependency HTTP response compression middleware (`zstd`, `br`, `gzip`, `deflate`) built on Bun 1.5's native compression APIs (`Bun.zstdCompressSync`, `Bun.gzipSync`, `Bun.deflateSync`, `brotliCompressSync`, and native `CompressionStream`).

## Installation

```bash
bun add @sunxjs/http-compress
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { compress } from "@sunxjs/http-compress";

HttpModule.forRoot({
  middleware: [compress({ threshold: 1024 })],
});
```
