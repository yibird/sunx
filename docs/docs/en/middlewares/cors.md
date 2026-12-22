# CORS (`@sunxjs/http-cors`)

`@sunxjs/http-cors` handles CORS response headers and `OPTIONS` preflight requests with static allowlists, `RegExp`, mixed arrays, async origin callbacks, automatic `Origin` reflection with `Vary: Origin` for credentials, and WICG Private Network Access. When `origin: "*"` and `credentials: false`, it uses a zero-overhead wildcard fast path.

Because unmatched requests flow through the global middleware pipeline, mounting `cors()` globally automatically short-circuits `OPTIONS` preflights without declaring `@Options` routes.

## Installation

```bash
bun add @sunxjs/http-cors
```

## API

### `cors(options?: CorsOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `origin` | `CorsOriginOption` | `"*"` | Allowed origin rule; reflects request `Origin` with `Vary: Origin` when `credentials: true` and `origin: "*"` |
| `methods` | `readonly string[] \| string` | `["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"]` | Preflight `Access-Control-Allow-Methods` |
| `allowedHeaders` | `readonly string[] \| string` | Reflects request | Echoes `Access-Control-Request-Headers` + `Vary` when omitted |
| `exposedHeaders` | `readonly string[] \| string` | `undefined` | `Access-Control-Expose-Headers` |
| `credentials` | `boolean` | `false` | Emits `Access-Control-Allow-Credentials: true` |
| `allowPrivateNetwork` | `boolean` | `false` | Responds to `Access-Control-Request-Private-Network: true` preflights |
| `maxAge` | `number` | `undefined` | Preflight cache TTL in seconds (non-negative integer) |
| `optionsSuccessStatus` | `number` | `204` | Preflight response status (`200`–`299` integer) |
| `preflightContinue` | `boolean` | `false` | When `true`, forwards preflight requests downstream |

```ts
type CorsOriginOption =
  | boolean
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | ((
      origin: string,
      ctx: HttpContext,
    ) => boolean | string | null | undefined | Promise<boolean | string | null | undefined>);
```

Unknown option keys, invalid `maxAge`, or non-2xx `optionsSuccessStatus` throw `HttpDefinitionError` at startup.

## Examples

### Basic: Static and RegExp Allowlist

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

export const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: [
        "https://app.example.com",
        /^https:\/\/[a-z0-9-]+\.preview\.example\.com$/,
      ],
      credentials: true,
      exposedHeaders: ["x-request-id", "ratelimit-remaining"],
      maxAge: 86_400,
    }),
  ],
});
```

### Advanced: Async Dynamic Origin Check

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

const allowedTenantOrigins = new Set(["https://acme.example.com", "https://beta.example.com"]);

export const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: async (origin, _ctx) => allowedTenantOrigins.has(origin),
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      allowedHeaders: ["content-type", "authorization", "x-tenant-id"],
      allowPrivateNetwork: true,
    }),
  ],
});
```
