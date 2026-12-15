# Architecture & Quick Start (`@sunxjs/auth`)

`@sunxjs/auth` is a **zero-third-party-dependency** authentication and authorization engine for `@sunxjs/core`. It combines Sa-Token-inspired session lifecycle ergonomics (`login`, `logout`, `kickout`, `replaced`, dual timeouts, multi-realm isolation, wildcard RBAC) with Sunx's strict DI discipline and compile-time literal safety.

## Subpath Exports

| Import Path | Exports | Optional Peer |
|---|---|---|
| `@sunxjs/auth` | `defineAuth`, `AuthModule`, `AuthService`, `createAuthService`, `definePolicy`, `matchPermission`, `MemoryAuthStore`, `CacheAuthStore`, `hashPassword`/`verifyPassword`/`needsPasswordRehash`, `signJwt`/`verifyJwt`, `getCurrentSession`, `AUTH_EVENTS`, `AuthError` hierarchy | None |
| `@sunxjs/auth/http` | `createHttpAuth`, `HttpAuthModule`, `HttpAuthMiddleware`, `httpAuth`, `@Public`/`@RequireAuth`/`@RequireRoles`/`@RequirePermissions`/`@UsePolicy`, signed cookies, `authenticateUpgrade` | `@sunxjs/http` |
| `@sunxjs/auth/rpc` | `createRpcAuth`, `rpcAuth`, `rpcAuthMeta`, `getRpcSession`, `requireRpcSession`, `authErrorToRpc` | `@sunxjs/rpc` |
| `@sunxjs/auth/redis` | `RedisAuthStore` (atomic Lua scripts, compatible with `Bun.RedisClient` / `ioredis`) | None |
| `@sunxjs/auth/testing` | `createTestAuth`, `verifyAuthStoreContract`, `createFakeRedisAuthClient` | None |

---

## 5-Minute Quick Start

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import { AuthModule, defineAuth, type AuthServiceOf } from "@sunxjs/auth";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";

// 1) Declare a strongly typed account realm
export const userAuth = defineAuth({
  realm: "user",
  roles: ["member", "vip", "admin"] as const,
  permissions: ["order:read", "order:write", "order:*"] as const,
  devices: ["web", "ios", "android"] as const,
}).withData<{ readonly tenantId: string }>();

// 2) Bind HTTP decorators, signed cookies, and DI middleware token
export const userHttp = createHttpAuth(userAuth, {
  cookie: { name: "user_sid", secret: process.env.COOKIE_SECRET ?? "dev-secret" },
});

@Controller("/orders")
@userHttp.RequireAuth() // Protect all endpoints in this controller by default
@Injectable(userAuth.token)
class OrdersController {
  constructor(private readonly auth: AuthServiceOf<typeof userAuth>) {}

  @Post("/login")
  @userHttp.Public() // Exempt from class-level @RequireAuth()
  async login(ctx: HttpContext) {
    // Issues session token and writes HttpOnly + SameSite=Lax signed cookie
    return userHttp.login(ctx, this.auth, "u-1", { device: "web", data: { tenantId: "t-1" } });
  }

  @Get("/")
  @userHttp.RequirePermissions(["order:read"], { orRole: "admin" })
  list(ctx: HttpContext) {
    const session = userHttp.requireSession(ctx); // Fully typed session.data.tenantId
    return { userId: session.subjectId, tenantId: session.data.tenantId };
  }
}

const userAuthMod = AuthModule.forRealm(userAuth, {
  ttl: 7 * 24 * 60 * 60 * 1000,
  activeTimeout: 30 * 60 * 1000,
  concurrency: { policy: "replace-same-device", maxSessions: 5 },
  resolveRoles: async (id) => (id === "u-admin" ? ["admin"] : ["member"]),
  resolvePermissions: async () => ["order:read"],
});

const app = await HttpFactory.create(
  defineModule({
    name: "RootModule",
    imports: [
      userAuthMod,
      HttpAuthModule.forRealm(userAuth, { imports: [userAuthMod], ...userHttp.options }),
      HttpModule.forRoot({
        controllers: [OrdersController],
        middleware: [userHttp.middlewareToken],
        server: { port: 3000 },
      }),
    ],
    providers: [OrdersController],
  }),
);
await app.listen();
```

## Chapters

- [Multi-Realm & Session Lifecycle](./realms-and-sessions)
- [RBAC & Resource Policies](./rbac-and-policies)
- [HTTP, Cookies & WebSocket](./http-and-websocket)
- [RPC, Distributed Stores & Crypto](./rpc-and-stores)
- [Events, Errors & Testing](./events-errors-and-testing)
