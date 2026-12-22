# @sunxjs/http-cors

Zero-dependency CORS and `OPTIONS` preflight middleware for `@sunxjs/http`.

## Install

```bash
bun add @sunxjs/http-cors
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

HttpModule.forRoot({
  middleware: [
    cors({
      origin: ["https://app.example.com", /^https:\/\/.*\.preview\.example\.com$/],
      credentials: true,
      exposedHeaders: ["X-Request-Id"],
      maxAge: 600,
    }),
  ],
});
```
