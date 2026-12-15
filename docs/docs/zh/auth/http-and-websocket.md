# HTTP、Cookie 与 WebSocket 集成（@sunxjs/auth/http）

`@sunxjs/auth/http` 将核心 `AuthService` 无缝桥接到 `@sunxjs/http`，提供全链路编译期强类型的路由装饰器、多来源令牌提取、HMAC 签名 Cookie 管理、启动期漏挂中间件防呆校验与 WebSocket 握手鉴权。

---

## 1. 强类型绑定工具集（`createHttpAuth`）

推荐通过 `createHttpAuth(auth, defaultOptions)` 为每个账号体系生成专属工具集，自动锁定该体系的 `realm`、角色、权限与会话数据类型：

```ts
import { createHttpAuth } from "@sunxjs/auth/http";
import { userAuth, adminAuth } from "./auth.ts";

// C 端：支持 Authorization: Bearer 与 HMAC-SHA256 签名 Cookie
export const userHttp = createHttpAuth(userAuth, {
  sources: ["header", "cookie"], // 默认配置 cookie 时即为 ["header", "cookie"]
  cookie: {
    name: "user_sid",
    secret: [process.env.COOKIE_SECRET_NEW!, process.env.COOKIE_SECRET_OLD!], // 支持密钥轮换数组
    options: {
      httpOnly: true,            // 默认 true，防 XSS 窃取
      sameSite: "lax",           // 默认 "lax"，防基础 CSRF
      secure: process.env.NODE_ENV === "production",
      path: "/",                 // 默认 "/"
    },
    clearOnUnauthorized: true,   // 默认 true：Cookie 失效返回 401 时自动下发 Max-Age=0 清理
    refreshOnRenew: true,        // 默认 true：滑动续期时同步刷新浏览器 Cookie
  },
});

// B 端：仅允许通过自定义请求头 X-Admin-Token 传递（不走 Bearer 前缀）
export const adminHttp = createHttpAuth(adminAuth, {
  header: "x-admin-token",
  scheme: null,                  // scheme 设为 null 时直接读取完整请求头值
});
```

---

## 2. 路由装饰器叠加与合并规则

5 个装饰器均拥有独立的类级与方法级 `MetadataKey`，**在同一类或同一方法上叠加使用绝不会互相覆盖**：

| 装饰器 | 可标注位置 | 说明 |
|---|---|---|
| `@userHttp.RequireAuth()` / `@RequireAuth()` | Class / Method | 要求已通过认证 |
| `@userHttp.Public()` / `@Public()` | Class / Method | 豁免类级认证装饰器或 `defaultProtected: true` |
| `@userHttp.RequireRoles(roles, { mode? })` | Class / Method | 要求角色满足（默认 `"all"`，支持 `"any"`） |
| `@userHttp.RequirePermissions(perms, { mode?, orRole? })` | Class / Method | 要求权限满足（支持通配符与 `orRole` 兜底） |
| `@userHttp.UsePolicy((session, ctx) => boolean)` | Class / Method | 认证与 RBAC 通过后执行的请求/资源级 Policy |

### 叠加与合并示例

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Delete, Get, Post, type HttpContext } from "@sunxjs/http";
import { getCurrentSession } from "@sunxjs/auth";
import { userAuth, userHttp, type UserAuthService } from "./auth.ts";

@Controller("/orders")
@userHttp.RequireAuth() // 类级：全 Controller 默认要求登录
@Injectable(userAuth.token)
export class OrdersController {
  constructor(private readonly auth: UserAuthService) {}

  // ① 方法级 @Public() 豁免类级 @RequireAuth()
  //    若请求仍携带合法令牌，默认 resolveOptionalSession=true 会顺带挂载会话，令牌非法也不阻塞公开访问
  @Get("/public-feed")
  @userHttp.Public()
  publicFeed(ctx: HttpContext) {
    const maybeUser = userHttp.getSession(ctx); // 未登录时为 undefined
    return { viewer: maybeUser?.subjectId ?? "guest" };
  }

  // ② 同时叠加 @RequirePermissions 与 @UsePolicy：两项均须通过才放行
  @Delete("/:ownerId/:orderId")
  @userHttp.RequirePermissions(["order:write"], { orRole: "admin" })
  @userHttp.UsePolicy((session, ctx) => session.subjectId === ctx.params.ownerId)
  remove(ctx: HttpContext<{ readonly ownerId: string; readonly orderId: string }>) {
    // 既可从 ctx 读取，也可在深层单例服务中通过 ALS getCurrentSession(userAuth) 读取
    const session = userHttp.requireSession(ctx);
    const alsSession = getCurrentSession(userAuth);
    return { deleted: ctx.params.orderId, by: session.subjectId, sameAls: alsSession?.sessionId === session.sessionId };
  }

  // ③ 登录并自动写 Cookie / 登出并自动清 Cookie
  @Post("/logout")
  async logout(ctx: HttpContext) {
    const ok = await userHttp.logout(ctx, this.auth);
    return { ok };
  }
}
```

:::warning 编译期防漏挂校验（Fail-Closed）

如果任何 Controller 或路由使用了 `@RequireAuth`、`@RequireRoles`、`@RequirePermissions` 或 `@UsePolicy`，但 `HttpModule` 忘记挂载对应 `realm` 的 `HttpAuthMiddleware`，`HttpServer` 在路由编译阶段会直接抛出 `AuthConfigurationError`，绝不会让受保护接口静默裸奔上线。

:::

---

## 3. 中间件装配：单体系 vs 多账号体系共存

### 单账号体系（`HttpAuthModule.forRoot` + `HttpAuthMiddleware`）

```ts
const authMod = AuthModule.forRoot({
  ttl: 7 * 24 * 60 * 60 * 1000,
  activeTimeout: 30 * 60 * 1000,
});

const AppModule = defineModule({
  name: "AppModule",
  imports: [
    authMod,
    HttpAuthModule.forRoot({ imports: [authMod], cookie: true }),
    HttpModule.forRoot({ middleware: [HttpAuthMiddleware] }),
  ],
});
```

### 多账号体系同端口共存（`HttpAuthModule.forRealm`）

多个 `HttpAuthMiddleware` 可以同时挂载到 `HttpModule.forRoot({ middleware: [userHttp.middlewareToken, adminHttp.middlewareToken] })`：当路由标注了 `@adminHttp.RequireRoles(...)`（`realm: "admin"`）时，`userHttp` 中间件会自动识别该路由属于其他 `realm` 并直接放行给 `adminHttp` 处理，彼此零干扰。

---

## 4. WebSocket `@OnUpgrade()` 握手鉴权

浏览器原生 `WebSocket` API 无法自定义 `Authorization` 请求头，通常依赖同源 Cookie 或显式开启的 Query 参数令牌。使用 `userHttp.authenticateUpgrade()` 一行即可完成握手认证与权限校验：

```ts
import { Injectable } from "@sunxjs/core";
import { OnOpen, OnUpgrade, WebSocket, type SocketContext, type UpgradeContext } from "@sunxjs/http";
import { userAuth, userHttp, type UserAuthService, type UserSession } from "./auth.ts";

@WebSocket("/ws/orders")
@Injectable(userAuth.token)
export class OrdersGateway {
  constructor(private readonly auth: UserAuthService) {}

  @OnUpgrade()
  async onUpgrade(ctx: UpgradeContext) {
    // 显式开启 query 来源以兼容浏览器 WS 握手；通过后自动把 session 写入 socket.data
    // 失败时直接返回带标准 401/403 JSON 体与 WWW-Authenticate 头的 Response 拒绝升级
    return userHttp.authenticateUpgrade(ctx, this.auth, {
      sources: ["header", "cookie", "query"],
      permissions: ["order:read"],
    });
  }

  @OnOpen()
  onOpen(ctx: SocketContext<{ readonly session: UserSession }>) {
    ctx.send(JSON.stringify({ welcome: ctx.data.session.subjectId }));
  }
}
```

---

## 5. `HttpAuthOptions` 完整配置表

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `sources` | `readonly ("header" \| "cookie" \| "query")[]` | 有 Cookie 时 `["header", "cookie"]`，否则 `["header"]` | 令牌提取优先级；`"query"` 默认关闭以防访问日志与 Referer 泄露 |
| `header` | `string` | `"authorization"` | 提取令牌的请求头名 |
| `scheme` | `string \| null` | `"Bearer"` | 认证方案前缀（大小写不敏感）；设为 `null` 或 `""` 读取整头 |
| `cookie` | `boolean \| string \| HttpAuthCookieConfig` | `undefined`（关闭） | Cookie 载体及 HMAC 签名配置 |
| `queryParam` | `string` | `"token"` | 仅当 `sources` 包含 `"query"` 时生效的查询参数名 |
| `defaultProtected` | `boolean` | `false` | 设为 `true` 时全站默认需要认证，仅 `@Public()` 豁免 |
| `resolveOptionalSession` | `boolean` | `true` | 公开路由携带合法令牌时顺带挂载会话 |
| `skip` | `(ctx: HttpContext) => boolean` | — | 完全跳过某些路径（如 `/health`） |
| `wwwAuthenticate` | `boolean` | `true` | 401 响应是否附带 RFC 6750 `WWW-Authenticate` 头 |
