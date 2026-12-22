# Cookie 与 Session

`@sunxjs/http` 在同一个客户端状态层中同时提供两种零第三方依赖的能力：

- **Cookie（`ctx.cookies` / `ctx.cookies`）**：`@sunxjs/http` 内置 `CookieJar`，负责按 RFC 6265 懒解析请求 `Cookie`、浏览器安全前缀校验、HMAC-SHA256 签名与延迟合并响应 `Set-Cookie`。
- **Session（`ctx.session` / `ctx.session` + `getSession<T>(ctx)`）**：与 `CookieJar` 同为 `@sunxjs/http` 核心内置能力（无需安装或挂载中间件），通过 `HttpModule.forRoot({ session })` 配置可插拔 `SessionStore`（默认惰性有界 `MemorySessionStore`，未访问 `session` 的请求零开销），支持签名 Cookie、密钥轮换、防会话固定攻击（`regenerate()`）、一次性 Flash 消息、滚动续期（`rolling`）以及异常路径提交。

| 维度 | Cookie / 签名 Cookie | 内置 Session（`ctx.session`） | `@sunxjs/auth` |
| --- | --- | --- | --- |
| 数据存放位置 | 客户端 `Cookie` | 服务端 `SessionStore`（客户端仅持会话 ID） | 认证模块自有会话模型 |
| 适用场景 | 主题偏好、轻量防篡改标记、CSRF token | 购物车、向导步骤、Flash 提示、通用服务端会话 | 完整登录态、RBAC / 权限与身份认证体系 |
| 容量与隐私 | 受浏览器 ~4KB 限制；签名**不等于**加密 | 容量由存储决定，敏感数据不暴露给客户端 | 面向用户身份与授权的安全模型 |
| 典型 API | `ctx.cookies.get/set/setSigned/getSigned` | `ctx.session`、`getSession<T>(ctx)`、`HttpModule.forRoot({ session })` | 认证服务与守卫 |

## 工作模型：懒解析与延迟提交

- **零额外热路径开销**：如果某个请求从未访问 `ctx.cookies`，框架不会解析 `Cookie` 头，也不会创建内部 `Map`。
- **延迟合并 `Set-Cookie`**：无论在全局中间件、局部中间件还是路由处理器中调用 `set()`、`setSigned()` 或 `delete()`，所有条目都会在响应出站前统一追加为多条 `Set-Cookie` 响应头。
- **不可变响应头安全**：追加 `Set-Cookie` 时优先原地写入；遇到不可变 `Response.headers`（例如 `Response.redirect()`）时自动无损克隆，不会抛出 `TypeError`。
- **异常路径不丢失**：成功响应、`ErrorFilter` 映射后的错误响应以及 `504` 超时响应均会完整保留已登记的 `Set-Cookie`。

## 读取请求 Cookie

`CookieJar` 提供 4 个只读查询方法：

| 方法 | 返回类型 | 说明 |
| --- | --- | --- |
| `get(name)` | `string \| undefined` | 读取指定名称的 Cookie 值 |
| `has(name)` | `boolean` | 判断请求是否携带指定名称的 Cookie |
| `getAll()` | `Readonly<Record<string, string>>` | 以冻结的**无原型对象**一次性返回全部 Cookie（免疫原型污染） |
| `entries()` | `IterableIterator<[string, string]>` | 遍历所有已解析的 `[name, value]` 键值对 |

### RFC 6265 解析语义

- **成对双引号剥离**（RFC 6265 §4.1.1）：自动去除包裹 Cookie 值的首尾双引号。
- **宽容解码**：自动执行 `decodeURIComponent()`；遇到非法百分号编码（如旧客户端发来的 `%E0%A4%A`）时回退保留原始字符串，不会导致请求崩溃。
- **同名首个生效**（RFC 6265 §5.4）：当请求头中出现多个同名 Cookie 时（例如浏览器按路径由具体到宽泛排序发送），保留**最先出现**的值。

```ts
import { Controller, Get, type RouteContext } from "@sunxjs/http";

@Controller("/preferences")
export class PreferencesController {
  @Get("/")
  show(ctx: RouteContext) {
    const theme = ctx.cookies.get("theme") ?? "system";
    const hasConsent = ctx.cookies.has("cookie_consent");
    const all = ctx.cookies.getAll();

    return { theme, hasConsent, all };
  }
}
```

## 写入与删除 Cookie

### `set(name, value, options?)` 与 `delete(name, options?)`

`CookieOptions` 复用了 Bun 原生的 `Omit<Bun.CookieInit, "name" | "value">`，常用属性如下：

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `path` | `string` | Cookie 生效路径；Session 类 Cookie 建议显式设为 `"/"` |
| `domain` | `string` | 生效域名；需要仅限当前 Host 时请省略（不要设置 `domain`） |
| `maxAge` | `number` | 相对有效期（秒） |
| `expires` | `Date \| number \| string` | 绝对过期时间 |
| `httpOnly` | `boolean` | 禁止前端 `document.cookie` 读取（防 XSS 窃取会话） |
| `secure` | `boolean` | 仅通过 HTTPS 传输 |
| `sameSite` | `"strict" \| "lax" \| "none"` | 跨站发送策略；设为 `"none"` 时必须同时设置 `secure: true` |
| `partitioned` | `boolean` | 启用 CHIPS 分区 Cookie（需配合 `secure: true`） |

### 浏览器安全前缀与属性强校验

浏览器会静默丢弃不符合安全前缀或 `SameSite=None` 规则的 `Set-Cookie`，极易造成线上难以排查的“登录失效”问题。`CookieJar` 在调用 `set()`、`setSigned()` 与 `delete()` 时会**立即校验**并在违规时抛出 `HttpDefinitionError`：

- `__Secure-` 前缀：必须设置 `secure: true`。
- `__Host-` 前缀：必须设置 `secure: true`、不能设置 `domain`，且 `path` 必须省略或为 `"/"`。
- `sameSite: "none"`：必须同时设置 `secure: true`。

### 同请求多路径安全迁移

待下发队列以 `name + path + domain` 作为去重键：
- 对同一 `name + path + domain` 多次调用 `set()`，后一次覆盖前一次；
- 对不同 `path` 或 `domain` 的同名 Cookie，可在**同一次请求**中安全共存（例如迁移旧路径会话 Cookie）：

```ts
import { Controller, Post, type RouteContext } from "@sunxjs/http";

@Controller("/auth")
export class AuthController {
  @Post("/login")
  login(ctx: RouteContext) {
    // 清理历史路径下的旧 Cookie，同时在根路径写入新会话 Cookie（支持链式调用）
    ctx.cookies
      .delete("sid", { path: "/legacy", httpOnly: true, secure: true })
      .set("__Host-session", "tok_live_abc", {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 7,
      });

    return { ok: true };
  }

  @Post("/logout", { status: 204 })
  logout(ctx: RouteContext) {
    // delete() 须匹配原 Cookie 的 path / domain 与安全前缀属性
    ctx.cookies.delete("__Host-session", {
      httpOnly: true,
      secure: true,
      path: "/",
    });
    return null;
  }
}
```

## 签名 Cookie 与零停机密钥轮换

对于需要在客户端保存、但不允许被篡改的轻量状态（如用户 ID、灰度分桶、记住我令牌等），可以直接使用内置的 HMAC-SHA256 签名方法，无需额外安装签名库：

- **`setSigned(name, value, secret, options?)`**：将 Cookie 格式化为 `s:<value>.<base64url-mac>` 并写入。
- **`getSigned(name, secret)`**：校验前缀与 MAC；缺失、格式损坏或签名不匹配时统一返回 `undefined`。

### 安全设计细节

1. **名称绑定防搬运**：MAC 计算覆盖完整的 `name=value`（而不仅是 `value`），攻击者无法把 `role=guest` 的签名值搬运到 `uid` 或其他 Cookie 上。
2. **恒定时间比对**：验签使用 `node:crypto` 的 `timingSafeEqual`，防止时序侧信道攻击。
3. **非空密钥校验**：`CookieSecret` 支持单密钥 `string` 或密钥数组 `readonly string[]`；空字符串、空数组或包含空项的数组会立即抛出 `HttpDefinitionError`。
4. **签名不等于加密**：HMAC 仅保证完整性与来源可信，原始 `value` 仍以明文存于 `s:<value>.<mac>` 中，**切勿在签名 Cookie 中存放密码、密钥或敏感隐私字段**。

### 零停机密钥轮换

向 `setSigned()` / `getSigned()` 传入密钥数组时：
- **写入**：始终使用数组**第 1 个**密钥签名；
- **读取**：按顺序尝试数组中**每一个**密钥验签，任一命中即通过。

标准轮换流程（三步零中断）：

1. 生成新密钥 `SECRET_V2`，将配置更新为 `[SECRET_V2, SECRET_V1]` 并发布——新登录用户使用 `V2` 签名，存量 `V1` 用户仍可正常通过验签。
2. 等待旧 Cookie 的最大 `maxAge` 过期（或在活跃请求中检测到旧签名后顺带用 `setSigned()` 重新签发）。
3. 将配置精简为 `[SECRET_V2]`，正式下线 `SECRET_V1`。

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, UnauthorizedError, type CookieSecret, type RouteContext } from "@sunxjs/http";
import { AppConfig } from "./config.ts";

@Injectable(AppConfig)
@Controller("/session")
export class SessionController {
  readonly #secrets: CookieSecret;

  constructor(config: AppConfig) {
    // 例如 ["new-secret-2026-06", "old-secret-2026-01"]
    this.#secrets = config.values.http.cookieSecrets;
  }

  @Post("/issue")
  issue(ctx: RouteContext) {
    ctx.cookies.setSigned("__Host-uid", "user_42", this.#secrets, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    return { issued: true };
  }

  @Get("/me")
  me(ctx: RouteContext) {
    const userId = ctx.cookies.getSigned("__Host-uid", this.#secrets);
    if (!userId) {
      throw new UnauthorizedError("Invalid or missing signed session cookie");
    }
    return { userId };
  }
}
```

## Session 会话管理

Session 与 Cookie 一样直接内置于 `@sunxjs/http` 核心中，无需注册任何中间件：在任意控制器或中间件中直接访问 `ctx.session` / `ctx.session`（或强类型辅助函数 `getSession<T>(ctx)`）即可读写会话；在默认配置下，未访问 `session` 的路由保持**零内存分配与零管线开销**。`Cookie` 只把一个 256-bit 随机 `sid`（或 HMAC 签名后的 `s:<sid>.<mac>`）发给浏览器，真正的业务数据保存在可插拔的 `SessionStore` 中。

### 在 `HttpModule.forRoot({ session })` 中配置 Session

```ts
import { HttpModule, MemorySessionStore } from "@sunxjs/http";

export interface AppSession {
  userId?: string;
  role?: "admin" | "member";
  cartCount?: number;
}

const http = HttpModule.forRoot({
  session: {
    name: "__Host-sid",
    secret: [process.env.SESSION_SECRET_V2!, process.env.SESSION_SECRET_V1!],
    ttlMs: 1000 * 60 * 60 * 24 * 7,
    rolling: true,
    store: new MemorySessionStore<AppSession>(10_000),
    cookie: {
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    },
    skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
  },
});
```

`HttpModuleOptions.session`（支持 `boolean | SessionOptions<T>`，默认启用惰性 `MemorySessionStore`；传 `false` 可显式禁用）常用选项如下（启动期会对未知键、非法 `ttlMs`、空 `secret` 及浏览器拒绝的 Cookie 前缀/属性立即抛出 `HttpDefinitionError`）：

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `secret` | `CookieSecret` | `undefined` | 可选 HMAC-SHA256 签名密钥或轮换数组 `[V2, V1]`；篡改的 Cookie 会在调用 `store.get()` **前**被直接拒绝 |
| `name` | `string` | `"sid"` | 会话 Cookie 名称（支持 `__Secure-` / `__Host-` 前缀强校验） |
| `ttlMs` | `number` | `86_400_000` (24h) | 服务端会话过期时间（毫秒） |
| `store` | `SessionStore<T>` | `new MemorySessionStore(maxEntries)` | 可插拔存储后端，支持同步或异步实现 |
| `maxEntries` | `number` | `10_000` | 默认 `MemorySessionStore` 的最大条目上限 |
| `cookie` | `CookieOptions` | `{ path: "/", httpOnly: true, sameSite: "lax", maxAge: Math.floor(ttlMs / 1000) }` | 显式传入 `cookie: { maxAge: undefined }` 可生成浏览器会话级 Cookie（关闭浏览器即失效） |
| `rolling` | `boolean` | `false` | 每次活跃请求自动滑动续期 TTL 并重新下发 `Set-Cookie`（优先调用 `store.touch`） |
| `saveUninitialized` | `boolean` | `false` | 是否为未写入任何数据的空新会话落盘并下发 Cookie |
| `genId` | `(ctx: HttpContext) => string` | 256-bit `base64url` 随机串 | 自定义会话 ID 生成函数（须返回非空字符串） |
| `skip` | `(ctx: HttpContext) => boolean \| Promise<boolean>` | `undefined` | 跳过加载与提交会话的请求（如探针、静态资源） |

### 在控制器中使用 `ctx.session` 与 `getSession<T>(ctx)`

在普通处理器和 Schema 校验后的 `RouteContext` 处理器中，均可直接访问 `ctx.session`（或通过 `getSession<AppSession>(ctx)` 获得带业务接口约束的强类型视图）。

| 属性 / 方法 | 返回类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 当前会话 ID |
| `isNew` / `isDirty` / `isDestroyed` | `boolean` | 会话状态标识 |
| `data` | `Readonly<T>` | 冻结的无原型浅拷贝快照，防止绕过 `set()` 静默修改 |
| `get(key)` / `has(key)` | `T[K] \| undefined` / `boolean` | 安全读取会话字段（基于 `Object.hasOwn`） |
| `set(key, value)` | `this` | 写入字段并标记脏状态（拒绝 `__proto__` / `constructor` / `prototype`） |
| `delete(key)` | `boolean` | 删除字段；仅在字段真实存在时标记脏状态 |
| `clear()` | `this` | 清空全部业务数据与 Flash 消息 |
| `touch()` | `this` | 仅续期 TTL，不重写未变更的负载（存储实现 `touch()` 时走快路径） |
| `regenerate(nextData?)` | `this` | 轮换新会话 ID 并删除旧持久化 ID，防会话固定攻击 |
| `destroy()` | `void` | 销毁服务端记录并下发过期 Cookie（`Max-Age=0`）；销毁后禁止再写入 |
| `flash(key, value)` | `this` | 写入一次性 Flash 消息（跨重定向有效） |
| `peekFlash<V>(key)` | `V \| undefined` | 仅查看 Flash 消息，不消费 |
| `consumeFlash<V>(key)` | `V \| undefined` | 读取并立即移除 Flash 消息 |

> 所有会话变更与 `Set-Cookie` 均在响应发送前由 `HttpServer` 自动提交：**即使处理器抛出异常或触发 `ErrorFilter`，已写入/销毁的会话变更仍会正确生效**。

### 登录防固定攻击（`regenerate()`）与登出（`destroy()`）

```ts
import { Controller, Get, getSession, Post, type RouteContext } from "@sunxjs/http";
import type { AppSession } from "./session.ts";

@Controller("/account")
export class AccountController {
  @Post("/login")
  login(ctx: RouteContext) {
    const sess = getSession<AppSession>(ctx);
    // 认证成功后轮换会话 ID，并自动从存储中删除旧 ID，杜绝会话固定攻击
    sess.regenerate({ userId: "user_42", role: "member" });
    return { ok: true, sessionId: sess.id };
  }

  @Get("/me")
  me(ctx: RouteContext) {
    const sess = getSession<AppSession>(ctx);
    return { isNew: sess.isNew, user: sess.get("userId") ?? null };
  }

  @Post("/logout", { status: 204 })
  logout(ctx: RouteContext) {
    // 从存储删除会话记录并向客户端下发 Max-Age=0 过期 Cookie
    getSession<AppSession>(ctx).destroy();
    return null;
  }
}
```

### 一次性 Flash 消息（PRG 重定向流程）

Flash 数据会随 `SessionRecord` 一起持久化（兼容 JSON 序列化），不会出现在 `session.data` 中：

```ts
import { Controller, Get, Post, type RouteContext } from "@sunxjs/http";

@Controller("/forms")
export class FormController {
  @Post("/submit")
  submit(ctx: RouteContext) {
    ctx.session.flash("notice", "配置已保存");
    return ctx.redirect("/forms/done", 303);
  }

  @Get("/done")
  done(ctx: RouteContext) {
    const notice = ctx.session.consumeFlash<string>("notice");
    return { notice: notice ?? null };
  }
}
```

### 可插拔 `SessionStore` 与生产建议

`MemorySessionStore` 内置有界 `maxEntries` 淘汰（优先清理最多 16 条过期项，再淘汰最旧活跃项）、`structuredClone` 读写隔离以及自动 `.unref()` 的周期清理定时器，适合单实例服务、开发环境与单元测试。**多实例或生产部署请实现 `SessionStore` 接口对接 Redis 或 `@sunxjs/cache`**：

```ts
import type { SessionData, SessionRecord, SessionStore } from "@sunxjs/http";

export class RedisSessionStore<T extends object = SessionData> implements SessionStore<T> {
  constructor(
    private readonly redis: {
      get(key: string): Promise<string | null>;
      set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
      del(key: string): Promise<unknown>;
      pexpire(key: string, ttlMs: number): Promise<unknown>;
    },
    private readonly prefix = "sess:",
  ) {}

  async get(id: string): Promise<SessionRecord<T> | undefined> {
    const raw = await this.redis.get(this.prefix + id);
    if (!raw) return undefined;
    const record = JSON.parse(raw) as SessionRecord<T>;
    return record.expiresAt > Date.now() ? record : undefined;
  }

  async set(id: string, record: SessionRecord<T>, ttlMs: number): Promise<void> {
    await this.redis.set(this.prefix + id, JSON.stringify(record), "PX", Math.ceil(ttlMs));
  }

  async delete(id: string): Promise<void> {
    await this.redis.del(this.prefix + id);
  }

  async touch(id: string, _expiresAt: number, ttlMs: number): Promise<void> {
    await this.redis.pexpire(this.prefix + id, Math.ceil(ttlMs));
  }
}
```

## 生产安全组合：Cookie + CORS + CSRF

当浏览器客户端通过 Cookie 维持会话（特别是前后端分离部署在不同子域或跨源访问）时，建议同时启用以下三道防线：

1. **Cookie 属性加固**：优先使用 `__Host-` 前缀、`httpOnly: true`、`secure: true`；同站使用 `sameSite: "lax"`（仅在确需跨站携带时才使用 `sameSite: "none"`）。
2. **显式 CORS 白名单**：在 `cors()` 中开启 `credentials: true` 时，务必指定明确的 `origin` 白名单（支持字符串与 `RegExp` 混合数组），避免生产环境使用通配回显。
3. **启用 `csrf()` 防护**：结合浏览器 Fetch Metadata（`Sec-Fetch-Site`）、`Origin` / `Referer` 校验以及可选的无状态双提交 Cookie（`doubleSubmit: true`）拦截跨站伪造写请求（详见 [中间件](/web/middleware-and-errors)）。

```ts
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";
import { helmet } from "@sunxjs/http-helmet";

const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: [
        "https://app.example.com",
        /^https:\/\/[a-z0-9-]+\.preview\.example\.com$/,
      ],
      credentials: true,
      maxAge: 600,
    }),
    csrf({
      trustedOrigins: ["https://app.example.com"],
      doubleSubmit: {
        cookieName: "csrf-token",
        headerName: "x-csrf-token",
        cookieOptions: {
          path: "/",
          secure: true,
          sameSite: "lax",
          httpOnly: false, // 前端脚本需读取后回填到 x-csrf-token 请求头
        },
      },
      skip: (ctx) => ctx.path.startsWith("/webhooks/"),
    }),
    helmet({ hsts: true }),
  ],
});
```

## 使用 `app.inject()` 进行零端口 Cookie 与 Session 测试

单元测试无需启动真实 TCP 端口，可通过 `app.inject()` 直接发送 `cookie` 请求头，并用 `res.headers.getSetCookie()` 断言全部下发的 `Set-Cookie`：

```ts
import { describe, expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";

describe("Auth cookies & sessions", () => {
  test("issues and verifies signed cookie", async () => {
    await using app = await HttpFactory.create(rootModule);

    const loginRes = await app.inject({ method: "POST", url: "/session/issue" });
    expect(loginRes.status).toBe(201);

    const setCookies = loginRes.headers.getSetCookie();
    expect(setCookies.length).toBe(1);
    const cookiePair = setCookies[0]!.split(";")[0]!;

    const meRes = await app.inject({
      url: "/session/me",
      headers: { cookie: cookiePair },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({ userId: "user_42" });
  });

  test("persists, rotates, and destroys server-side session", async () => {
    await using app = await HttpFactory.create(rootModule);

    const loginRes = await app.inject({ method: "POST", url: "/account/login" });
    expect(loginRes.status).toBe(201);
    const sessionCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;

    const meRes = await app.inject({
      url: "/account/me",
      headers: { cookie: sessionCookie },
    });
    expect(await meRes.json()).toEqual({ isNew: false, user: "user_42" });

    const logoutRes = await app.inject({
      method: "POST",
      url: "/account/logout",
      headers: { cookie: sessionCookie },
    });
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.getSetCookie()[0]).toContain("Max-Age=0");
  });
});
```
