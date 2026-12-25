---
"@sunxjs/http": minor
"@sunxjs/auth": patch
"@sunxjs/idempotency": patch
"@sunxjs/http-basic-auth": patch
"@sunxjs/http-cache": patch
"@sunxjs/http-compress": patch
"@sunxjs/http-ip-filter": patch
"@sunxjs/http-msgpack": patch
"@sunxjs/http-proxy": patch
"@sunxjs/http-static": patch
"@sunxjs/http-timing": patch
---

Preserve validated undefined values and distinguish optional schemas from raw input. Reject unknown route options, mismatched metadata and invalid async or decorated results. Explicitly validated responses now use the selected Standard Schema input type.

Middleware callbacks now check context and continuation variance. Use `HttpMiddleware<true>` for synchronous middleware, `<boolean>` for dynamic flags and `RegisteredMiddleware` for mixed object lists. First-party middleware declarations reflect their actual execution modes.
