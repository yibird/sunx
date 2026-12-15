# HTTP, Cookies & WebSocket (`@sunxjs/auth/http`)

## 1. Typed Realm Toolkit (`createHttpAuth`)

```ts
import { createHttpAuth } from "@sunxjs/auth/http";
import { userAuth, adminAuth } from "./auth.ts";

export const userHttp = createHttpAuth(userAuth, {
  sources: ["header", "cookie"], // Query tokens stay disabled unless explicitly added
  cookie: {
    name: "user_sid",
    secret: [process.env.COOKIE_SECRET_NEW!, process.env.COOKIE_SECRET_OLD!], // Key rotation
    options: { httpOnly: true, sameSite: "lax", path: "/" },
    clearOnUnauthorized: true,   // Sends Max-Age=0 on 401 when cookie token is invalid/kicked
    refreshOnRenew: true,        // Refreshes cookie on sliding renewal
  },
});

export const adminHttp = createHttpAuth(adminAuth, {
  header: "x-admin-token",
  scheme: null, // Read raw header value without Bearer prefix
});
```

## 2. Composable Decorators & Fail-Closed Startup Check

`@Public()`, `@RequireAuth()`, `@RequireRoles()`, `@RequirePermissions()`, and `@UsePolicy()` each use distinct class and method `MetadataKey`s, so stacking multiple decorators on the same controller or route composes cleanly without overwriting.

If any route declares auth requirements without a matching `HttpAuthMiddleware` for its realm, `HttpServer` throws `AuthConfigurationError` during route compilation.

## 3. WebSocket `@OnUpgrade()` Authentication

```ts
@WebSocket("/ws/orders")
@Injectable(userAuth.token)
export class OrdersGateway {
  constructor(private readonly auth: UserAuthService) {}

  @OnUpgrade()
  onUpgrade(ctx: UpgradeContext) {
    // Opt-in query token for browser WebSocket handshakes; returns { allow: true, data: { session } } or 401/403 Response
    return userHttp.authenticateUpgrade(ctx, this.auth, {
      sources: ["header", "cookie", "query"],
      permissions: ["order:read"],
    });
  }
}
```

## 4. `HttpAuthOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `sources` | `readonly ("header" \| "cookie" \| "query")[]` | `["header", "cookie"]` with cookie, else `["header"]` | Token lookup order; `"query"` is opt-in only |
| `header` | `string` | `"authorization"` | Header name |
| `scheme` | `string \| null` | `"Bearer"` | Auth scheme prefix (`null` for raw header) |
| `cookie` | `boolean \| string \| HttpAuthCookieConfig` | `undefined` | Cookie name, HMAC signing secret, and flags |
| `queryParam` | `string` | `"token"` | Query parameter name when `"query"` is enabled |
| `defaultProtected` | `boolean` | `false` | Protect all non-`@Public()` routes automatically |
| `resolveOptionalSession` | `boolean` | `true` | Populate session on public routes when a valid token is sent |
| `wwwAuthenticate` | `boolean` | `true` | Attach RFC 6750 `WWW-Authenticate` header on 401 |
