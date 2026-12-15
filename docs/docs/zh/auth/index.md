# 架构与快速开始（@sunxjs/auth）

`@sunxjs/auth` 是面向 `@sunxjs/core` 的**零第三方运行时依赖**认证与鉴权模块。它吸收了 Sa-Token 在业务会话治理上的极简体验（登录、登出、踢人下线、顶人下线、双超时滑动续期、多账号体系隔离、通配符 RBAC），同时严格遵守 Sunx 的架构纪律：

- **绝无全局可变单例**：所有服务通过 `@sunxjs/core` DI 注入，支持多应用实例与并行单测完全隔离；请求级上下文仅通过按 `realm` 隔离的 `AsyncLocalStorage` 只读暴露。
- **全链路编译期类型安全**：通过 `defineAuth()` 定义角色、权限、设备与会话自定义载荷的精确类型，装饰器、RPC 元数据与业务代码均享 100% 编辑器补全。
- **协议与存储解耦**：根包零协议耦合，HTTP、RPC、Redis 存储与测试工装按需从独立子路径引入。

---

## 子路径导出全景

| 导入路径 | 定位与主要导出 | 可选 Peer 依赖 |
|---|---|---|
| `@sunxjs/auth` | 核心引擎：`defineAuth`、`AuthModule`、`AuthService`、`createAuthService`、`definePolicy`、`matchPermission`、`MemoryAuthStore`、`CacheAuthStore`、`hashPassword`/`verifyPassword`/`needsPasswordRehash`、`signJwt`/`verifyJwt`、`getCurrentSession`、`AUTH_EVENTS`、`AuthError` 系列 | 无（零依赖） |
| `@sunxjs/auth/http` | HTTP / Cookie / WebSocket 适配：`createHttpAuth`、`HttpAuthModule`、`HttpAuthMiddleware`、`httpAuth`、`@Public`/`@RequireAuth`/`@RequireRoles`/`@RequirePermissions`/`@UsePolicy`、`authenticateUpgrade` | `@sunxjs/http` |
| `@sunxjs/auth/rpc` | RPC 拦截器与元数据：`createRpcAuth`、`rpcAuth`、`rpcAuthMeta`、`getRpcSession`、`requireRpcSession`、`authErrorToRpc` | `@sunxjs/rpc` |
| `@sunxjs/auth/redis` | 分布式 Redis 会话存储：`RedisAuthStore`（内置原子 Lua 脚本，兼容 `Bun.RedisClient` / `ioredis`） | 无（Bun 原生） |
| `@sunxjs/auth/testing` | 虚拟时钟工装与契约验收：`createTestAuth`、`verifyAuthStoreContract`、`createFakeRedisAuthClient` | 无 |

---

## 安装

```bash
bun add @sunxjs/core @sunxjs/auth

# 按需安装协议宿主
bun add @sunxjs/http   # 使用 @sunxjs/auth/http 时
bun add @sunxjs/rpc    # 使用 @sunxjs/auth/rpc 时
```

---

## 5 分钟快速开始（HTTP 登录 + 权限保护 + 踢人下线）

### 1. 定义强类型账号体系（`auth.ts`）

```ts
import { defineAuth, type AuthServiceOf, type SessionOf } from "@sunxjs/auth";
import { createHttpAuth } from "@sunxjs/auth/http";

// ① 定义 "user" 账号体系：绑定角色、权限与设备字面量联合类型
export const userAuth = defineAuth({
  realm: "user",                                             // 账号体系标识，用于隔离存储前缀与 DI Token
  roles: ["member", "vip", "admin"] as const,                // 允许的角色集合
  permissions: ["order:read", "order:write", "order:*"] as const, // 允许的权限集合
  devices: ["web", "ios", "android"] as const,               // 允许的登录设备类型
}).withData<{ readonly tenantId: string }>();                // 细化 session.data 的强类型结构

// ② 绑定 HTTP 装饰器、Cookie 助手与中间件 Token（全链路自动继承上述类型）
export const userHttp = createHttpAuth(userAuth, {
  cookie: {
    name: "user_sid",                                        // Cookie 名称
    secret: process.env.COOKIE_SECRET ?? "dev-cookie-secret", // 启用 HMAC-SHA256 签名 Cookie
  },
});

export type UserSession = SessionOf<typeof userAuth>;
export type UserAuthService = AuthServiceOf<typeof userAuth>;
```

### 2. 在 Controller 中使用声明式鉴权与命令式治理（`orders.controller.ts`）

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, type HttpContext } from "@sunxjs/http";
import { userAuth, userHttp, type UserAuthService } from "./auth.ts";

@Controller("/orders")
@userHttp.RequireAuth()        // 类级默认要求已登录（所有未标 @Public 的端点均受保护）
@Injectable(userAuth.token)    // 通过强类型 Token 注入 AuthService
export class OrdersController {
  constructor(private readonly auth: UserAuthService) {}

  @Post("/login")
  @userHttp.Public()           // 豁免类级 @RequireAuth，允许未登录访问
  async login(ctx: HttpContext) {
    const body = (await ctx.req.json()) as { userId: string; device?: "web" | "ios" };
    // 登录签发令牌，并自动写入 HttpOnly + SameSite=Lax 的签名 Cookie
    const { token, session } = await userHttp.login(ctx, this.auth, body.userId, {
      device: body.device ?? "web",
      data: { tenantId: "tenant-1" },
    });
    return { token, sessionId: session.sessionId };
  }

  @Get("/")
  // 校验 "order:read" 权限；若用户没有该权限但持有 "admin" 角色，通过 orRole 兜底放行
  @userHttp.RequirePermissions(["order:read"], { orRole: "admin" })
  list(ctx: HttpContext) {
    // 100% 类型安全读取当前会话（session.data.tenantId 直接自动补全）
    const session = userHttp.requireSession(ctx);
    return { userId: session.subjectId, tenantId: session.data.tenantId };
  }

  @Post("/:userId/kick")
  @userHttp.RequireRoles(["admin"]) // 仅管理员可强制踢人下线
  async kick(ctx: HttpContext<{ readonly userId: string }>) {
    // 踢出目标用户的 web 端会话；被踢端下次请求将收到 HTTP 401 + details.reason="kicked"
    const kicked = await this.auth.kickout(ctx.params.userId, { device: "web" });
    return { kicked };
  }
}
```

### 3. 装配模块并启动（`main.ts`）

```ts
import { defineModule } from "@sunxjs/core";
import { ErrorFilter, HttpFactory, HttpModule } from "@sunxjs/http";
import { AuthModule } from "@sunxjs/auth";
import { HttpAuthModule } from "@sunxjs/auth/http";
import { userAuth, userHttp } from "./auth.ts";
import { OrdersController } from "./orders.controller.ts";

// ① 注册 "user" 账号体系核心服务模块
const userAuthModule = AuthModule.forRealm(userAuth, {
  mode: "stateful",            // 默认有状态随机令牌（仅存 SHA-256 摘要），支持即时踢人与滑动续期
  ttl: 7 * 24 * 60 * 60 * 1000, // 绝对有效期 7 天（毫秒）
  activeTimeout: 30 * 60 * 1000, // 连续 30 分钟无操作自动过期（抛出 AuthUnauthenticatedError，reason="inactive"）
  concurrency: {
    policy: "replace-same-device", // 同端（如两个 web）后者顶掉前者，跨端（web + ios）允许共存
    maxSessions: 5,                // 单用户最多同时在线 5 台设备，超限淘汰最早会话
  },
  resolveRoles: async (userId) => (userId === "u-admin" ? ["admin"] : ["member"]),
  resolvePermissions: async () => ["order:read"],
});

const rootModule = defineModule({
  name: "RootModule",
  imports: [
    userAuthModule,
    // ② 注册 HTTP 认证中间件模块（传入 userAuthModule 以满足 Core 严格模块边界）
    HttpAuthModule.forRealm(userAuth, {
      imports: [userAuthModule],
      ...userHttp.options,
    }),
    // ③ 将 userHttp.middlewareToken 挂载到 HttpModule
    HttpModule.forRoot({
      controllers: [OrdersController],
      middleware: [userHttp.middlewareToken],
      server: { port: 3000 },
    }),
  ],
  providers: [OrdersController],
});

const app = await HttpFactory.create(rootModule);
await app.listen();
```

---

## 章节导航

- [多账号体系与会话生命周期](./realms-and-sessions) — 详解 `defineAuth`、`AuthModule`、`stateful`/`jwt`/`hybrid-jwt`、双超时滑动续期、多端互斥与踢人 API。
- [角色权限（RBAC）与资源策略](./rbac-and-policies) — 详解通配符权限规则、`orRole`、`@sunxjs/cache` 权限缓存与 `definePolicy()`。
- [HTTP、Cookie 与 WebSocket 集成](./http-and-websocket) — 详解 5 大装饰器叠加规则、编译期防漏挂校验、签名 Cookie 与 `@OnUpgrade()` 鉴权。
- [RPC 集成、分布式存储与密码学](./rpc-and-stores) — 详解 `@sunxjs/auth/rpc`、`RedisAuthStore`/`CacheAuthStore`、`hashPassword` 与 RFC 7519 JWT。
- [审计事件、错误与测试工装](./events-errors-and-testing) — 详解 `AUTH_EVENTS`、`AuthError` 异常体系与虚拟时钟测试。
