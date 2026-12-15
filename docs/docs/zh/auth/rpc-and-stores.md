# RPC 集成、分布式存储与密码学原语

本章覆盖 `@sunxjs/auth/rpc` 的 RPC 过程鉴权、生产级分布式会话存储（`RedisAuthStore` / `CacheAuthStore`），以及 `@sunxjs/auth` 内置的零第三方依赖密码学原语。

---

## 1. `@sunxjs/rpc` 集成（`@sunxjs/auth/rpc`）

使用 `createRpcAuth(userAuth)` 为 RPC 过程提供编译期强类型的 `meta()` / `publicMeta()` 与统一洋葱拦截器（同时保护 `query`、`mutation` 与 `stream` 过程）：

```ts
import { createRpcServer, defineProcedure, defineRpcRouter } from "@sunxjs/rpc";
import { getCurrentSession } from "@sunxjs/auth";
import { createRpcAuth } from "@sunxjs/auth/rpc";
import { userAuth } from "./auth.ts";

// 绑定账号体系与提取选项
const userRpc = createRpcAuth(userAuth, {
  header: "authorization", // 默认 "authorization"
  scheme: "Bearer",        // 默认 "Bearer"
  cookieName: "user_sid",  // 可选：请求头缺失时回退解析 Cookie 头
  defaultProtected: false, // 设为 true 时未标 publicMeta() 的过程默认需要认证
});

const router = defineRpcRouter({
  // 公开过程
  health: defineProcedure.meta(userRpc.publicMeta()).query(() => ({ ok: true })),

  orders: defineRpcRouter({
    // 受保护 Unary 过程：自动校验权限，并支持 orRole 兜底
    list: defineProcedure
      .meta(userRpc.meta({ permissions: ["order:read"], orRole: "admin" }))
      .query(({ ctx }) => {
        const session = userRpc.requireSession(ctx); // 类型自动推导为 SessionOf<typeof userAuth>
        const als = getCurrentSession(userAuth);     // 同时自动绑定到 AsyncLocalStorage
        return { subjectId: session.subjectId, tenantId: session.data.tenantId, alsOk: !!als };
      }),

    // 受保护 Server Streaming 过程：前置鉴权在建立 SSE 流之前完成
    watch: defineProcedure
      .meta(userRpc.meta({ roles: ["admin"] }))
      .stream(async function* ({ ctx }) {
        const session = userRpc.requireSession(ctx);
        yield { connectedAs: session.subjectId };
      }),
  }),
});

export const rpcServer = createRpcServer({
  router,
  interceptors: [userRpc.interceptor(authService)], // 自动将 401/403 映射为 RPC_CODES.Unauthenticated / PermissionDenied
});
```

---

## 2. 分布式会话存储（`RedisAuthStore` / `CacheAuthStore` / `MemoryAuthStore`）

### 方式一：生产集群推荐——`RedisAuthStore`（`@sunxjs/auth/redis`）

零第三方依赖，直接复用 Bun 原生 `Bun.RedisClient` 或 `ioredis` 连接。会话写入与主体活跃集合（`SET`）索引维护全部通过原子 Lua 脚本（`SET_SESSION_LUA` / `DELETE_SESSION_LUA`）执行，绝不使用阻塞式 `KEYS` 命令：

```ts
import { AuthModule } from "@sunxjs/auth";
import { RedisAuthStore } from "@sunxjs/auth/redis";

// 场景 A：复用应用已有的共享 Redis 连接（ownsClient 默认 false，AuthService 关闭时不会误关共享连接）
const sharedRedis = new Bun.RedisClient(process.env.REDIS_URL);
const sharedStore = new RedisAuthStore({
  client: sharedRedis,
  keyPrefix: "myapp:auth", // Redis Key 前缀，默认 "sunx:auth"
});

// 场景 B：由 Store 独占管理连接（内部创建 Bun.RedisClient，ownsClient 自动为 true，close() 时自动断开）
const dedicatedStore = new RedisAuthStore({
  url: process.env.REDIS_URL,
  keyPrefix: "myapp:auth",
});

export const authMod = AuthModule.forRoot({
  store: sharedStore,
  ttl: 7 * 24 * 60 * 60 * 1000,
  activeTimeout: 30 * 60 * 1000,
});
```

### 方式二：复用 `@sunxjs/cache`（`CacheAuthStore`）

若应用已经接入 `@sunxjs/cache`（例如多级 L1/L2 缓存），可直接从 `@sunxjs/auth` 根入口导入 `CacheAuthStore` 适配，内置单节点并发索引写互斥：

```ts
import { CacheAuthStore } from "@sunxjs/auth";

const store = new CacheAuthStore({
  cache: appCache,           // 兼容 Cache 与 ScopedCache
  ownsCache: false,          // 默认 false，不关闭外部共享缓存
  keyPrefix: "myapp:auth",
});
```

### 方式三：进程内存储（`MemoryAuthStore`）

开发、单机部署与单元测试默认使用 `MemoryAuthStore`，支持 `maxEntries`（默认 `100_000`）与惰性过期清理（无残留定时器）。

---

## 3. 零第三方依赖密码学原语

以下工具均从 `@sunxjs/auth` 根入口直接导出，无需安装 `bcrypt`、`jsonwebtoken` 或 `jose`：

### 密码哈希（基于 `Bun.password`）

```ts
import { hashPassword, verifyPassword, needsPasswordRehash } from "@sunxjs/auth";

// 默认使用 OWASP 推荐的 argon2id，并内置 maxPasswordBytes=1024 防超大载荷 DoS
const hash = await hashPassword(plainPassword, {
  algorithm: "argon2id", // 可选 "argon2id" | "argon2d" | "argon2i" | "bcrypt"
  memoryCost: 65536,     // KiB
  timeCost: 2,
});

// 校验密码（对空串、超长输入或损坏哈希安全返回 false，不泄露异常）
const valid = await verifyPassword(plainPassword, hash);

// 登录成功后检测是否需要平滑升级历史低强度哈希（如从 bcrypt 迁移到 argon2id）
if (valid && needsPasswordRehash(hash, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 })) {
  const upgraded = await hashPassword(plainPassword, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 });
  await userRepo.updatePasswordHash(user.id, upgraded);
}
```

### RFC 7519 JWT 签发与验签（支持 `kid` 密钥轮换与非对称算法）

```ts
import { signJwt, verifyJwt, decodeJwtHeader } from "@sunxjs/auth";

// 1. 对称 HMAC（HS256 / HS384 / HS512）+ kid 密钥环平滑轮换
const token = await signJwt(
  { role: "admin", tenantId: "t-1" },
  {
    algorithm: "HS256",
    secret: process.env.JWT_KEY_V2!,
    kid: "v2",              // 写入 header.kid，验签端据此精准选钥
    issuer: "sunx-auth",
    audience: "api",
    subject: "u-42",
    expiresIn: 15 * 60 * 1000, // 过期时长（毫秒）
  },
);

const { payload, header } = await verifyJwt<{ readonly role: string }>(token, {
  algorithms: ["HS256"],    // 必填算法白名单，严格拒绝 alg="none" 与算法混淆攻击
  keys: {
    v1: process.env.JWT_KEY_V1!, // 旧密钥继续验签过渡期令牌
    v2: process.env.JWT_KEY_V2!, // 新密钥
  },
  issuer: "sunx-auth",
  audience: "api",
  clockToleranceMs: 5_000,  // 允许最多 5 秒时钟偏差
});

// 2. 非对称 Web Crypto（RS256 / ES256 / EdDSA）
const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const esToken = await signJwt({ sub: "svc-a" }, { algorithm: "ES256", secret: keyPair.privateKey, expiresIn: 5 * 60 * 1000 });
const esVerified = await verifyJwt(esToken, { algorithms: ["ES256"], secret: keyPair.publicKey });
```

### 令牌生成、摘要与常量时间比较

| 函数 | 说明 |
|---|---|
| `generateOpaqueToken(opts?)` | CSPRNG（`crypto.getRandomValues`）生成 Base64URL 高熵令牌，默认 32 字节（256 bit），支持 `{ byteLength, prefix }` |
| `sha256Hex(input)` / `sha256Base64Url(input)` | 基于硬件加速 `Bun.CryptoHasher("sha256")` 计算摘要 |
| `timingSafeEqualBytes(a, b)` / `timingSafeEqualString(a, b)` | 基于 `node:crypto` `timingSafeEqual` 的常量时间比对，防时序侧信道 |
