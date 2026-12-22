# Reverse Proxy & API Gateway (`@sunxjs/http-proxy`)

`@sunxjs/http-proxy` is a zero-dependency, zero-buffered streaming HTTP reverse proxy and API gateway middleware driven by **Bun's native `fetch()`**:

- **Zero-buffered duplex streaming**: Streams `ctx.request.body` directly to upstream and pipes `upstreamRes.body` back to the client (`decompress: false` preserves raw `gzip` / `br` / `zstd` payloads without double decode/re-encode overhead).
- **RFC 9110 §7.6.1 hop-by-hop stripping**: Strips standard hop-by-hop headers (`Connection`, `Keep-Alive`, `Transfer-Encoding`, `TE`, `Trailer`, `Upgrade`, etc.) plus headers dynamically nominated in `Connection` in both directions—writing `X-Forwarded-*` *after* stripping to defeat `Connection: X-Forwarded-For` header smuggling.
- **Enforced gateway timeouts**: Aborts stalled upstream calls with `504 Gateway Timeout` and maps unreachable upstreams to `502 Bad Gateway`.
- **SSRF origin locking**: Pins permitted upstream origins at startup (`allowedOrigins` is mandatory for dynamic `target` functions), blocks non-HTTP(S) schemes, embedded credentials, and cross-origin path rewrites, and disables server-side redirect following (`redirect: "manual"`) while rewriting upstream `Location` headers back to the gateway address.
- **Zero-Promise local fast path**: Marked `sync: true` so non-matching prefixes and `skip`-matched routes fall through synchronously with zero Promise allocation.

## Installation

```bash
bun add @sunxjs/http-proxy
```

## API

### `proxy(options: ProxyOptions): HttpMiddleware` (alias: `reverseProxy`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `target` | `string \| URL \| (ctx) => string \| URL \| Promise<string \| URL>` (required) | — | Static upstream URL or per-request target resolver |
| `allowedOrigins` | `readonly string[]` | `[new URL(target).origin]` | Permitted upstream `Origin` allowlist (required when `target` is a function) |
| `prefix` | `string` | `"/"` | Only proxy requests matching this URL path prefix |
| `stripPrefix` | `boolean` | `false` | Strip `prefix` before forwarding (emits `X-Forwarded-Prefix` when stripped) |
| `rewrite` | `(path: string, ctx: HttpContext) => string` | `undefined` | Rewrite upstream path/query on the locked target origin |
| `timeoutMs` | `number` | `30_000` | Upstream gateway timeout in milliseconds (`504 Gateway Timeout`; `0` disables) |
| `xfwd` | `boolean` | `true` | Attach `X-Forwarded-For`, `Proto`, `Host`, and `Port` headers |
| `trustProxyChain` | `boolean` | `false` | Append to incoming `X-Forwarded-*` chain instead of overwriting from `ctx.ip` |
| `changeOrigin` | `boolean` | `true` | Replace upstream `Host` header with the target origin host |
| `rewriteLocation` | `boolean` | `true` | Rewrite upstream origin in `3xx` `Location` headers back to the gateway host |
| `headers` | `Record<string, string \| null> \| (ctx) => ...` | `undefined` | Set or remove (`null`) outbound request headers |
| `responseHeaders` | `Record<string, string \| null> \| (res, ctx) => ...` | `undefined` | Set or remove (`null`) downstream response headers |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | Bypass proxy and execute local routes synchronously when returning `true` |

## Examples

### Basic: Prefix-Mounted Microservice Reverse Proxy

```ts
import { HttpModule } from "@sunxjs/http";
import { proxy } from "@sunxjs/http-proxy";

export const http = HttpModule.forRoot({
  server: { trustedProxies: 1 },
  middleware: [
    proxy({
      prefix: "/api/orders",
      stripPrefix: true,
      target: "http://orders.internal:4002",
      timeoutMs: 10_000,
      headers: {
        "x-internal-gateway": "sunx-edge",
      },
    }),
  ],
});
```

### Advanced: Dynamic Multi-Region API Gateway with SSRF Origin Lock

```ts
import { proxy } from "@sunxjs/http-proxy";

const tenantGateway = proxy({
  prefix: "/v1/tenants",
  stripPrefix: true,
  allowedOrigins: [
    "http://tenant-eu.internal:5001",
    "http://tenant-us.internal:5001",
  ],
  target: (ctx) =>
    ctx.headers.get("x-region") === "eu"
      ? "http://tenant-eu.internal:5001"
      : "http://tenant-us.internal:5001",
  timeoutMs: 5_000,
});
```
