# @sunxjs/http-csrf

Zero-dependency CSRF protection middleware (`Sec-Fetch-Site` Fetch Metadata, `Origin`/`Referer` verification, and constant-time double-submit cookies) for `@sunxjs/http`.

## Install

```bash
bun add @sunxjs/http-csrf
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { csrf } from "@sunxjs/http-csrf";

HttpModule.forRoot({
  middleware: [
    csrf({
      trustedOrigins: ["https://app.example.com"],
      doubleSubmit: true,
    }),
  ],
});
```
