# Cookie 管理与签名

`@sunx/http` 通过请求上下文上的 `ctx.cookies`（处理器中为 `input.cookies`）提供零第三方依赖的 `CookieJar`：既负责按 RFC 6265 懒解析请求 `Cookie`，也负责安全校验、HMAC-SHA256 签名与延迟合并响应 `Set-Cookie`。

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
import { Controller, Get, type Input } from "@sunx/http";

@Controller("/preferences")
export class PreferencesController {
  @Get("/")
  show(input: Input) {
    const theme = input.cookies.get("theme") ?? "system";
    const hasConsent = input.cookies.has("cookie_consent");
    const all = input.cookies.getAll();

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

浏览器会静默丢弃不符合安全前缀或 `SameSite=None` 规则的 `Set-Cookie`，极易造成线上难以排查的“登录失效”问题。`CookieJar` 在调用 `set()`、`setSigned()` 与 `delete()` 时会**立即校验**并在违规时抛出 `HttpDefinitionError`（错误码 `SXH5002`）：

- `__Secure-` 前缀：必须设置 `secure: true`。
- `__Host-` 前缀：必须设置 `secure: true`、不能设置 `domain`，且 `path` 必须省略或为 `"/"`。
- `sameSite: "none"`：必须同时设置 `secure: true`。

### 同请求多路径安全迁移

待下发队列以 `name + path + domain` 作为去重键：
- 对同一 `name + path + domain` 多次调用 `set()`，后一次覆盖前一次；
- 对不同 `path` 或 `domain` 的同名 Cookie，可在**同一次请求**中安全共存（例如迁移旧路径会话 Cookie）：

```ts
import { Controller, Post, type Input } from "@sunx/http";

@Controller("/auth")
export class AuthController {
  @Post("/login")
  login(input: Input) {
    // 清理历史路径下的旧 Cookie，同时在根路径写入新会话 Cookie（支持链式调用）
    input.cookies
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
  logout(input: Input) {
    // delete() 须匹配原 Cookie 的 path / domain 与安全前缀属性
    input.cookies.delete("__Host-session", {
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
import { Injectable } from "@sunx/core";
import { Controller, Get, Post, UnauthorizedError, type CookieSecret, type Input } from "@sunx/http";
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
  issue(input: Input) {
    input.cookies.setSigned("__Host-uid", "user_42", this.#secrets, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    return { issued: true };
  }

  @Get("/me")
  me(input: Input) {
    const userId = input.cookies.getSigned("__Host-uid", this.#secrets);
    if (!userId) {
      throw new UnauthorizedError("Invalid or missing signed session cookie");
    }
    return { userId };
  }
}
```

## 生产安全组合：Cookie + CORS + CSRF

当浏览器客户端通过 Cookie 维持会话（特别是前后端分离部署在不同子域或跨源访问）时，建议同时启用以下三道防线：

1. **Cookie 属性加固**：优先使用 `__Host-` 前缀、`httpOnly: true`、`secure: true`；同站使用 `sameSite: "lax"`（仅在确需跨站携带时才使用 `sameSite: "none"`）。
2. **显式 CORS 白名单**：在 `cors()` 中开启 `credentials: true` 时，务必指定明确的 `origin` 白名单（支持字符串与 `RegExp` 混合数组），避免生产环境使用通配回显。
3. **启用 `csrf()` 防护**：结合浏览器 Fetch Metadata（`Sec-Fetch-Site`）、`Origin` / `Referer` 校验以及可选的无状态双提交 Cookie（`doubleSubmit: true`）拦截跨站伪造写请求（详见 [中间件、状态与错误处理](/web/middleware-and-errors#2-csrfoptions)）。

```ts
import { HttpModule, cors, csrf, securityHeaders } from "@sunx/http";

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
    securityHeaders({ hsts: true }),
  ],
});
```

## 使用 `app.inject()` 进行零端口 Cookie 测试

单元测试无需启动真实 TCP 端口，可通过 `app.inject()` 直接发送 `cookie` 请求头，并用 `res.headers.getSetCookie()` 断言全部下发的 `Set-Cookie`：

```ts
import { describe, expect, test } from "bun:test";
import { HttpFactory } from "@sunx/http";

describe("Auth cookies", () => {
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
});
```
