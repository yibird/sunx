# 中间件

`@sunxjs/http` 的中间件采用经典的洋葱模型（`(ctx, next) => Response | Promise<Response>`），所有中间件在启动期一次性折叠为单条执行链（标记 `sync: true` 的同步中间件完整保留零 `Promise` 快速路径）。核心包内置路由、校验、Cookie 与服务端 Session（详见 [Cookie 与 Session](/web/cookies)），并将 16 个官方零依赖横切中间件拆分为按需安装的独立 `@sunxjs/http-*` 包（含 [`@sunxjs/http-static`](/web/static-files)），用什么装什么；HTTP 状态码、`HttpError` 与 `ErrorFilter` 详见 [异常过滤器](/web/exception-filters)。

## 4 种 `MiddlewareInput` 注册形态

无论在 `HttpModule.forRoot({ middleware })`、`app.use(...)`、`@Middleware(...)` 还是 `ControllerEntry.middleware` 中，均统一接受以下 4 种形态：

| 形态 | 类型 | 典型场景 |
| --- | --- | --- |
| 1. 纯函数 | `HttpMiddlewareFn`: `(ctx, next) => Response \| Promise<Response>` | 轻量无状态逻辑（计时、注入请求头、快速鉴权） |
| 2. 实例对象 | `HttpMiddleware`: `{ handle(ctx, next) { ... } }` | 工厂函数生成的配置化中间件（如 `cors()`、`rateLimit()`、`httpLogging()`） |
| 3. DI 类或 Token | `InjectionToken<HttpMiddleware>` | 需要通过构造函数注入服务、配置或日志器的类中间件（唯一 class Provider 自动推断所属模块） |
| 4. 完整条目 | `{ middleware: Token, module?: ModuleInput }` | 来自工厂/`useValue`/alias Provider，或多模块声明同名 token 时显式指定所属模块 |

```ts
import { Injectable, LOGGER, createToken, defineModule, type Logger } from "@sunxjs/core";
import {
  HttpModule,
  UnauthorizedError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

// 1. 纯函数中间件
const timingMiddleware = async (ctx: HttpContext, next: HttpNext) => {
  const start = performance.now();
  const res = await next();
  res.headers.set("x-response-time", `${(performance.now() - start).toFixed(2)}ms`);
  return res;
};

// 2. 直接 HttpMiddleware 对象（如工厂函数返回）
const apiVersionHeader: HttpMiddleware = {
  async handle(_ctx, next) {
    const res = await next();
    res.headers.set("x-api-version", "2026-01");
    return res;
  },
};

// 3. DI 类中间件（自动注入依赖并自动推断模块）
@Injectable(LOGGER)
export class AuditMiddleware implements HttpMiddleware {
  constructor(private readonly logger: Logger) {}

  async handle(ctx: HttpContext, next: HttpNext) {
    const res = await next();
    this.logger.info("request audited", { method: ctx.method, path: ctx.path, status: res.status });
    return res;
  }
}

// 4. 工厂 Token 中间件（需要显式指定 module）
const API_KEY_GUARD = createToken<HttpMiddleware>("API_KEY_GUARD");
const authModule = defineModule({
  name: "Auth",
  providers: [
    AuditMiddleware,
    {
      provide: API_KEY_GUARD,
      useFactory: (): HttpMiddleware => ({
        handle(ctx, next) {
          if (ctx.headers.get("x-api-key") !== "secret") {
            throw new UnauthorizedError("Invalid API key");
          }
          return next();
        },
      }),
    },
  ],
});

const http = HttpModule.forRoot({
  middleware: [
    cors(),                                          // 形态 2：实例对象
    timingMiddleware,                                // 形态 1：纯函数
    apiVersionHeader,                                // 形态 2：实例对象
    AuditMiddleware,                                 // 形态 3：DI 类 Token
    { middleware: API_KEY_GUARD, module: authModule }, // 形态 4：显式 { middleware, module }
  ],
});
```

## 三种中间件

`@sunxjs/http` 的中间件按 **全局 → Controller（局部）→ 路由方法** 三个作用域在启动期一次性折叠为单条执行链：

```text
全局中间件
  HttpModule.forRoot({ middleware })
    ──▶ app.use(...)
      ──▶ Controller 局部中间件
            ControllerEntry.middleware (显式注册模式)
              ──▶ @Controller(..., { middleware }) / defineController(..., { middleware })
                ──▶ 类级 @Middleware(...)
                  ──▶ 方法级 @Middleware(...)
                    ──▶ 输入校验 -> 路由处理器 (内含 ErrorFilter)
```

| 作用域 | 作用范围 | 注册方式 | 未匹配路由（404 / OPTIONS）是否经过 |
| --- | --- | --- | --- |
| **全局中间件** | 应用内所有路由 | `HttpModule.forRoot({ middleware })`、`app.use(...)` | 是（因此 `cors()` 可自动短路预检请求） |
| **Controller 局部中间件** | 仅当前控制器内的路由 | `@Controller(..., { middleware })`、类级 `@Middleware(...)`、`defineController(..., { middleware })`、`ControllerEntry.middleware` | 否 |
| **方法中间件** | 仅单个路由方法 | 方法级 `@Middleware(...)` | 否 |

### 全局中间件

全局中间件对整个 HTTP 应用生效，适合 `cors()`、`helmet()`、`health()`、统一计时、请求日志与全局限流等横切能力。**未匹配到路由的请求（如 `404` 和 `OPTIONS` 预检请求）同样会经过全局中间件管线。**

支持两种注册方式，按执行顺序从外到内依次为：

1. **模块声明期（推荐）**：`HttpModule.forRoot({ middleware: [...] })`
   在根模块或启动模块中统一声明，执行最靠外，支持全部 4 种 `MiddlewareInput`（纯函数、实例对象、DI 类/Token、`{ middleware, module }`）：

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { health } from "@sunxjs/http-health";
import { helmet } from "@sunxjs/http-helmet";

export const appModule = defineModule({
  name: "App",
  imports: [
    HttpModule.forRoot({
      middleware: [
        cors({ origin: "https://app.example.com", credentials: true }),
        helmet(),
        health(),
        timingMiddleware,
        AuditMiddleware, // DI 类中间件
      ],
    }),
  ],
  providers: [AuditMiddleware],
});
```

2. **启动期动态追加**：`app.use(...middlewares)`
   在 `HttpFactory.create()` 之后、`app.listen()` 或首次 `app.inject()` 编译路由之前调用，追加在 `forRoot({ middleware })` **之后**执行。路由编译完成后再次调用会抛出 `HttpDefinitionError`：

```ts
const app = await HttpFactory.create(appModule, { logger });
app.use(timingMiddleware, cors({ origin: "https://app.example.com" }));
await app.listen(3000);
```

### Controller 中间件

Controller 中间件仅对**当前控制器内的所有路由**生效，不会影响其他控制器或未匹配路由，适合模块/资源级的鉴权、角色校验、局部限流与请求体限制等场景。

`@sunxjs/http` 提供以下声明方式，**均不会关闭全应用自动发现**：

1. **类级 `@Middleware(...middlewares)`**（推荐，支持堆叠）
   可直接装饰 `@Controller` 类，也可一次传入多个中间件；若在同一类上堆叠多个 `@Middleware`，框架会按代码**从上到下**的视觉顺序执行：

```ts
import { Controller, Get, Post, Middleware, type RouteContext } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

@Middleware(requireAuth)
@Controller("/billing")
export class BillingController {
  @Get("/invoices")
  list(ctx: RouteContext) {
    // 执行顺序：全局中间件 -> requireAuth -> list
    return [];
  }

  @Middleware(requireAdmin, rateLimit({ limit: 10, window: 60_000 }))
  @Post("/refund")
  refund(ctx: RouteContext) {
    // 执行顺序：全局中间件 -> requireAuth -> requireAdmin -> rateLimit -> refund
    return { refunded: true };
  }
}
```

2. **`@Controller(prefix, { middleware })` 选项**（也可写作 `@Controller({ prefix, middleware })`）
   将路由前缀与控制器级局部中间件内聚在同一个装饰器中：

```ts
@Controller("/orders", { middleware: [requireAuth, auditOrder] })
export class OrdersController {
  @Get("/")
  list() {
    // 执行顺序：全局中间件 -> requireAuth -> auditOrder -> list
    return [];
  }
}
```

3. **函数式 `defineController(prefix, { middleware }, setup)`**
   不依赖装饰器的函数式控制器同样支持 `middleware` 选项，作用范围与类级 `@Middleware` 一致。

4. **显式注册模式：`ControllerEntry.middleware`**
   当在 `HttpModule.forRoot({ controllers: [...] })` 中显式指定控制器清单时，可通过 `{ controller, middleware }` 从外部为单个控制器挂载局部中间件（常用于复用第三方或通用控制器）：

```ts
HttpModule.forRoot({
  controllers: [
    { controller: OrdersController, middleware: [requireAuth] },
  ],
});
```

:::tip 同一控制器多种写法叠加时的顺序

若同时使用多种方式，执行顺序从外到内严格为：
`ControllerEntry.middleware` → `@Controller({ middleware })` → 类级 `@Middleware(...)` → 方法级 `@Middleware(...)`。
（注意：`@Controller` 的 `excludes` 选项用于**排除整个端点不参与路由注册**，而不是仅跳过中间件；若只需对个别接口豁免中间件，请把该接口拆到独立控制器或改用方法级 `@Middleware` / `@SetMetadata` 标记跳过。）

:::

### 路由中间件

路由中间件仅对**单个路由方法**生效，适合高成本或敏感接口（如退款、登录限流、大文件上传限制、单接口 Webhook 验签等）。

支持以下两种声明方式：

1. **方法级 `@Middleware(...middlewares)`**（支持堆叠）
   在单个路由方法上直接挂载一个或多个中间件；单次传入时按参数**从左到右**执行，多个 `@Middleware` 堆叠时按代码**从上到下**的视觉顺序执行：

```ts
import { Controller, Get, Post, Middleware, type RouteContext } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";
import { rateLimit } from "@sunxjs/http-rate-limit";

@Controller("/auth")
export class AuthController {
  @Get("/public")
  health() {
    // 不经过任何路由级中间件
    return { ok: true };
  }

  @Middleware(rateLimit({ limit: 5, window: 60_000 }))
  @Middleware(bodyLimit({ maxBytes: 4 * 1024 }))
  @Post("/login")
  login(ctx: RouteContext) {
    // 执行顺序：全局中间件 -> Controller 中间件 -> rateLimit -> bodyLimit -> login
    return { token: "..." };
  }
}
```

2. **函数式 `defineController` 路由级 `{ middleware }`**
   在 `r.get()`、`r.post()` 等路由注册方法的选项对象中传入 `middleware` 数组：

```ts
import { defineController } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

export const authController = defineController("/auth", (r) => {
  r.post(
    "/login",
    { middleware: [rateLimit({ limit: 5, window: 60_000 })] },
    () => ({ token: "..." }),
  );
});
```

## 类型化状态键与路由元数据

### 共享请求状态：`createStateKey<T>()`

不要把任意属性挂在 `req` 上，也不要使用容易冲突的字符串键。使用 `createStateKey<T>()` 创建隔离的强类型 `StateKey<T>`，配合 `ctx.set()` / `ctx.get()` 在中间件与处理器之间传递数据（未写入时零 `Map` 分配）：

```ts
import {
  Controller,
  Get,
  UnauthorizedError,
  Middleware,
  createStateKey,
  type HttpContext,
  type HttpNext,
  type RouteContext,
} from "@sunxjs/http";

interface AuthUser {
  readonly id: string;
  readonly role: "admin" | "member";
}

export const CURRENT_USER = createStateKey<AuthUser>("app:currentUser");

export const requireAuth = async (ctx: HttpContext, next: HttpNext) => {
  const token = ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new UnauthorizedError("Missing bearer token");
  ctx.set(CURRENT_USER, { id: "u_42", role: "admin" });
  return next();
};

@Middleware(requireAuth)
@Controller("/me")
export class ProfileController {
  @Get("/")
  me(ctx: RouteContext) {
    const user = ctx.get(CURRENT_USER); // AuthUser | undefined
    return { user };
  }
}
```

### 声明式路由元数据：`createMetadataKey<T>()` 与 `@SetMetadata`

结合 `createMetadataKey` 与 `@SetMetadata`，可以在路由上声明权限角色、审计标签等静态元数据，由中间件通过 `ctx.route.metadata.get(key)` 零开销读取（方法级覆盖类级）：

```ts
import {
  Controller,
  ForbiddenError,
  Get,
  SetMetadata,
  createMetadataKey,
  type HttpContext,
  type HttpNext,
} from "@sunxjs/http";

const ROLES = createMetadataKey<readonly string[]>("app:roles");

const requireRole = async (ctx: HttpContext, next: HttpNext) => {
  const required = ctx.route.metadata.get(ROLES) as readonly string[] | undefined;
  const user = ctx.get(CURRENT_USER);
  if (required && (!user || !required.includes(user.role))) {
    throw new ForbiddenError("Insufficient permissions");
  }
  return next();
};

@Controller("/admin")
export class AdminController {
  @Get("/settings")
  @SetMetadata(ROLES, ["admin"])
  settings() {
    return { maintenanceMode: false };
  }
}
```

## 官方独立 HTTP 中间件包

为了保持 `@sunxjs/http` 核心体积最小化（Cookie 与服务端 Session 作为核心能力直接内置，详见 [Cookie 与 Session](/web/cookies)），Sunx 将 16 个高频生产中间件拆分为独立的 `@sunxjs/http-*` 包（全部零第三方运行时依赖）。每个中间件的安装、完整 API 与代码示例已独立收录在 **中间件集合** 菜单中：

- 安全与边界：[CORS 跨域](/middlewares/cors) · [CSRF 防护](/middlewares/csrf) · [Helmet 安全头](/middlewares/helmet) · [限流](/middlewares/rate-limit) · [请求体限制](/middlewares/body-limit) · [IP 过滤](/middlewares/ip-filter) · [Basic Auth 基本认证](/middlewares/basic-auth) · [Webhook 验签](/middlewares/webhook)
- 缓存与传输：[ETag 缓存协商](/middlewares/etag) · [SWR 响应缓存](/middlewares/cache) · [响应压缩](/middlewares/compress) · [MessagePack 编解码](/middlewares/msgpack) · [静态文件](/middlewares/static) · [反向代理](/middlewares/proxy)
- 运维与诊断：[Server-Timing 计时](/middlewares/timing) · [健康检查](/middlewares/health)

## 下一步

有关 HTTP 状态码（`HttpStatus` / `HttpStatusText`）、9 个内置 HTTP 错误子类以及自定义可注入 `ErrorFilter`，请参阅 [异常过滤器](/web/exception-filters)。
