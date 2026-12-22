# @sunxjs/http-helmet

Zero-dependency security headers middleware (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Strict-Transport-Security`, `Content-Security-Policy`, `Permissions-Policy`) for `@sunxjs/http`.

## Install

```bash
bun add @sunxjs/http-helmet
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { helmet } from "@sunxjs/http-helmet";

HttpModule.forRoot({
  middleware: [
    helmet({
      hsts: true,
      csp: "default-src 'self'",
    }),
  ],
});
```
