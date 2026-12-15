# RPC, Distributed Stores & Cryptography

## 1. `@sunxjs/rpc` Integration (`@sunxjs/auth/rpc`)

```ts
import { createRpcServer, defineProcedure, defineRpcRouter } from "@sunxjs/rpc";
import { createRpcAuth } from "@sunxjs/auth/rpc";
import { userAuth } from "./auth.ts";

const userRpc = createRpcAuth(userAuth);

const router = defineRpcRouter({
  health: defineProcedure.meta(userRpc.publicMeta()).query(() => ({ ok: true })),
  orders: defineRpcRouter({
    list: defineProcedure
      .meta(userRpc.meta({ permissions: ["order:read"], orRole: "admin" }))
      .query(({ ctx }) => ({ subjectId: userRpc.requireSession(ctx).subjectId })),
  }),
});

const rpcServer = createRpcServer({
  router,
  interceptors: [userRpc.interceptor(authService)],
});
```

## 2. Distributed Stores (`RedisAuthStore` & `CacheAuthStore`)

```ts
import { AuthModule, CacheAuthStore } from "@sunxjs/auth";
import { RedisAuthStore } from "@sunxjs/auth/redis";

// Reuse shared Bun.RedisClient (ownsClient defaults to false; uses atomic Lua scripts, never KEYS)
const sharedRedis = new Bun.RedisClient(process.env.REDIS_URL);
const redisStore = new RedisAuthStore({ client: sharedRedis, keyPrefix: "myapp:auth" });

// Or adapt an existing @sunxjs/cache instance
const cacheStore = new CacheAuthStore({ cache: appCache, keyPrefix: "myapp:auth" });

AuthModule.forRoot({
  store: redisStore,
  ttl: 7 * 24 * 60 * 60 * 1000,
  activeTimeout: 30 * 60 * 1000,
});
```

## 3. Zero-Dependency Cryptography Primitives

```ts
import {
  hashPassword,
  verifyPassword,
  needsPasswordRehash,
  signJwt,
  verifyJwt,
  generateOpaqueToken,
} from "@sunxjs/auth";

// Bun.password (argon2id default + maxPasswordBytes=1024 DoS guard)
const hash = await hashPassword("S3cur3-P@ss!");
const ok = await verifyPassword("S3cur3-P@ss!", hash);
if (ok && needsPasswordRehash(hash, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 })) {
  // upgrade stored hash
}

// RFC 7519 JWT (HS256/HS384/HS512/RS256/ES256/EdDSA, mandatory algorithms allowlist, kid rotation)
const jwt = await signJwt({ role: "admin" }, { algorithm: "HS256", secret: keyV2, kid: "v2", expiresIn: 15 * 60 * 1000 });
const { payload } = await verifyJwt(jwt, { algorithms: ["HS256"], keys: { v1: keyV1, v2: keyV2 } });

const opaque = generateOpaqueToken({ byteLength: 32, prefix: "sxa_" });
```
