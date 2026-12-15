# `@sunxjs/auth`

Zero-dependency authentication and authorization for `@sunxjs/core` (Bun >= 1.4.4).

Combines Sa-Token-inspired session lifecycle ergonomics (`login`, `logout`, `kickout`, `replaced`, multi-device concurrency, dual TTL + sliding renewal, multi-realm isolation, wildcard RBAC + `orRole`) with `sunx`'s strict DI discipline, end-to-end TypeScript literal safety, Bun-native & Web Crypto security primitives, and optional protocol/store subpath exports.

## Subpath Exports

| Subpath | Purpose |
| --- | --- |
| `@sunxjs/auth` | Core `AuthService`, `AuthModule`, `defineAuth`, `definePolicy`, RBAC wildcard matching, `AsyncLocalStorage` session context, `MemoryAuthStore`, `CacheAuthStore`, Bun-native password hashing, CSPRNG/SHA-256 helpers, RFC 7519 JWT (`HS256`/`HS384`/`HS512`/`RS256`/`ES256`/`EdDSA`), typed `AuthError` subclasses, `AUTH_EVENTS` |
| `@sunxjs/auth/http` | `@sunxjs/http` integration: `createHttpAuth`, `httpAuth`, `HttpAuthMiddleware`, `HttpAuthModule`, `@Public`, `@RequireAuth`, `@RequireRoles`, `@RequirePermissions`, `@UsePolicy`, signed cookies, WebSocket `authenticateUpgrade`, compile-time missing-middleware guard |
| `@sunxjs/auth/rpc` | `@sunxjs/rpc` integration: `createRpcAuth`, `rpcAuth`, `rpcAuthMeta`, `getRpcSession`, `requireRpcSession`, `authErrorToRpc` |
| `@sunxjs/auth/redis` | `RedisAuthStore` (zero-dep `Bun.RedisClient` / `ioredis` compatible client with atomic Lua scripts and strict `ownsClient` boundary) |
| `@sunxjs/auth/testing` | `createTestAuth`, `verifyAuthStoreContract`, `createFakeRedisAuthClient` |

## Quick Start

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import { AuthModule, defineAuth, type AuthServiceOf } from "@sunxjs/auth";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";

export const userAuth = defineAuth({
  realm: "user",
  roles: ["member", "admin"] as const,
  permissions: ["order:read", "order:write", "order:*"] as const,
  devices: ["web", "ios"] as const,
}).withData<{ readonly tenantId: string }>();

export const userHttp = createHttpAuth(userAuth, {
  cookie: { name: "user_sid", secret: process.env.COOKIE_SECRET ?? "dev-secret" },
});

@Controller("/orders")
@userHttp.RequireAuth()
@Injectable(userAuth.token)
class OrdersController {
  constructor(private readonly auth: AuthServiceOf<typeof userAuth>) {}

  @Post("/login")
  @userHttp.Public()
  async login(ctx: HttpContext) {
    return userHttp.login(ctx, this.auth, "u-1", {
      device: "web",
      data: { tenantId: "t-1" },
    });
  }

  @Get("/")
  @userHttp.RequirePermissions(["order:read"], { orRole: "admin" })
  list(ctx: HttpContext) {
    const session = userHttp.requireSession(ctx);
    return { subjectId: session.subjectId, tenantId: session.data.tenantId };
  }
}

const userAuthMod = AuthModule.forRealm(userAuth, {
  ttl: 7 * 24 * 60 * 60 * 1000,
  activeTimeout: 30 * 60 * 1000,
  renewThrottle: 60 * 1000,
  concurrency: { policy: "replace-same-device", maxSessions: 5 },
  resolveRoles: async (id) => (id === "u-admin" ? ["admin"] : ["member"]),
  resolvePermissions: async () => ["order:read"],
});

const AppModule = defineModule({
  name: "AppModule",
  imports: [
    userAuthMod,
    HttpAuthModule.forRealm(userAuth, { imports: [userAuthMod], ...userHttp.options }),
    HttpModule.forRoot({
      controllers: [OrdersController],
      middleware: [userHttp.middlewareToken],
    }),
  ],
  providers: [OrdersController],
});

const app = await HttpFactory.create(AppModule);
```
