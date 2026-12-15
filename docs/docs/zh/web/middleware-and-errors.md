# 中间件、状态与错误处理

`@sunxjs/http` 的中间件采用经典的洋葱模型（`async (ctx, next) => Response`），所有中间件在启动期一次性折叠为单条执行链。结合类型化状态键、7 个零依赖内置生产中间件、9 个语义化 HTTP 错误类以及可依赖注入的 `ErrorFilter`，即可构建完整的横切能力层。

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
  cors,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";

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

## 中间件挂载层级与执行顺序

中间件按 **全局 → Controller → 路由方法** 的确定性顺序在启动期折叠：

```text
HttpModuleOptions.middleware
  ──▶ app.use(...)
    ──▶ ControllerEntry.middleware (精确模式)
      ──▶ 类级 @Middleware(...)
        ──▶ 方法级 @Middleware(...)
          ──▶ 输入校验 -> 路由处理器 (内含 ErrorFilter)
```

### 动态追加全局中间件：`app.use(...)`

在 `HttpFactory.create()` 之后、`app.listen()` 或首次 `app.inject()` 编译路由之前，可以通过 `app.use(...)` 追加全局中间件（路由编译后再次调用会抛出 `HttpDefinitionError`）：

```ts
const app = await HttpFactory.create(rootModule, { logger });
app.use(timingMiddleware, cors({ origin: "https://app.example.com" }));
await app.listen(3000);
```

### 类级与方法级 `@Middleware(...)`

`@Middleware` 可直接装饰 `@Controller` 类或路由方法，**不会关闭全应用自动发现**。即使在同一目标上堆叠多个 `@Middleware`，框架也会按照代码从上到下的视觉顺序执行：

```ts
import { Controller, Get, Post, Middleware, type Input } from "@sunxjs/http";

@Middleware(requireAuth)
@Controller("/billing")
export class BillingController {
  @Get("/invoices")
  list(input: Input) {
    // 执行顺序：全局中间件 -> requireAuth -> list
    return [];
  }

  @Middleware(requireAdmin, rateLimit({ limit: 10, windowMs: 60_000 }))
  @Post("/refund")
  refund(input: Input) {
    // 执行顺序：全局中间件 -> requireAuth -> requireAdmin -> rateLimit -> refund
    return { refunded: true };
  }
}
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
  type Input,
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
  me(input: Input) {
    const user = input.get(CURRENT_USER); // AuthUser | undefined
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

## 7 个零依赖内置生产中间件

`@sunxjs/http` 内置 7 个高频生产中间件，全部零第三方依赖，直接返回 `HttpMiddleware` 实例对象，可传入 `HttpModuleOptions.middleware`、`app.use()` 或 `@Middleware()`。

### 1. `cors(options?)`

支持静态白名单、正则、字符串与正则混合数组、动态异步判定函数、`credentials` 自动回显 `Origin` + `Vary: Origin`、WICG Private Network Access，以及自动短路 `OPTIONS` 预检请求（借助未匹配路由走全局中间件管线的特性，无需额外声明 `@Options` 路由）。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `origin` | `boolean \| string \| RegExp \| readonly (string \| RegExp)[] \| (origin, ctx) => ...` | `"*"` | 允许来源；`credentials: true` 且 `origin: "*"` 时自动回显请求 `Origin` 并附加 `Vary: Origin` |
| `methods` | `readonly string[] \| string` | `["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"]` | 预检 `Access-Control-Allow-Methods` |
| `allowedHeaders` | `readonly string[] \| string` | 回显请求头 | 省略时自动回显 `Access-Control-Request-Headers` 并追加 `Vary` |
| `exposedHeaders` | `readonly string[] \| string` | `undefined` | `Access-Control-Expose-Headers` |
| `credentials` | `boolean` | `false` | 是否下发 `Access-Control-Allow-Credentials: true` |
| `allowPrivateNetwork` | `boolean` | `false` | 响应 `Access-Control-Request-Private-Network: true` 预检并下发 `Access-Control-Allow-Private-Network: true` |
| `maxAge` | `number` | `undefined` | 预检缓存秒数（非负整数） |
| `optionsSuccessStatus` | `number` | `204` | 预检响应状态码（200–299） |
| `preflightContinue` | `boolean` | `false` | 为 `true` 时预检请求继续交由下游处理 |

```ts
cors({
  origin: [
    "https://app.example.com",
    /^https:\/\/[a-z0-9-]+\.preview\.example\.com$/,
  ],
  credentials: true,
  exposedHeaders: ["x-request-id", "ratelimit-remaining"],
  maxAge: 86_400,
});
```

### 2. `csrf(options?)`

与 [Cookie 认证](/web/cookies) 配套的现代 CSRF 防护中间件：结合浏览器 Fetch Metadata（`Sec-Fetch-Site`）与 `Origin` / `Referer` 来源校验，并可选启用无状态双提交 Cookie（`timingSafeEqual` 恒定时间比对），校验失败抛出 `ForbiddenError`（`403`）。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `safeMethods` | `readonly string[]` | `["GET", "HEAD", "OPTIONS"]` | 视为安全（免拦截）的 HTTP 方法 |
| `trustedOrigins` | `readonly (string \| RegExp)[]` | `[]` | 额外信任的跨站来源白名单（字符串或正则） |
| `allowSameSite` | `boolean` | `false` | 是否放行 `Sec-Fetch-Site: same-site`（同站不同子域请求） |
| `requireOrigin` | `boolean` | `false` | 缺少 `Sec-Fetch-Site`、`Origin` 与 `Referer` 时是否拒绝（拦截非浏览器直连） |
| `doubleSubmit` | `boolean \| CsrfDoubleSubmitOptions` | `undefined` | 启用无状态双提交 Cookie：安全方法自动下发 32 字节随机令牌，变更方法校验 Cookie 与请求头一致 |
| `skip` | `(ctx) => boolean \| Promise<boolean>` | `undefined` | 返回 `true` 时跳过检查（如 Webhook 回调） |
| `message` | `string` | `"CSRF validation failed"` | 校验失败时 `ForbiddenError` 的错误消息 |

```ts
csrf({
  trustedOrigins: ["https://app.example.com"],
  doubleSubmit: {
    cookieName: "csrf-token",
    headerName: "x-csrf-token",
    cookieOptions: { path: "/", secure: true, sameSite: "lax", httpOnly: false },
  },
  skip: (ctx) => ctx.path.startsWith("/webhooks/"),
});
```

### 3. `securityHeaders(options?)`

启动期预计算静态头表，仅在响应尚未设置同名头时补齐安全策略，零热路径拼接开销。任意选项传 `false` 可禁用对应默认头。

| 选项 | 对应响应头 | 默认值 |
| --- | --- | --- |
| `contentTypeOptions` | `X-Content-Type-Options` | `"nosniff"` |
| `frameOptions` | `X-Frame-Options` | `"DENY"` |
| `referrerPolicy` | `Referrer-Policy` | `"no-referrer"` |
| `crossOriginOpenerPolicy` | `Cross-Origin-Opener-Policy` | `"same-origin"` |
| `crossOriginResourcePolicy` | `Cross-Origin-Resource-Policy` | 未设置 |
| `hsts` | `Strict-Transport-Security` | 未设置（`true` 输出 `max-age=31536000; includeSubDomains`，支持 `{ maxAge, includeSubDomains, preload }`） |
| `csp` | `Content-Security-Policy` | 未设置 |
| `permissionsPolicy` | `Permissions-Policy` | 未设置 |

```ts
securityHeaders({
  hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
  csp: "default-src 'self'",
  frameOptions: "SAMEORIGIN",
});
```

### 4. `rateLimit(options)`

固定窗口限流中间件，默认内置**有界内存存储**（自动 `.unref()` 周期清理过期桶，达到 `maxEntries` 上限时淘汰最早条目防 OOM），同时通过 `RateLimitStore` 协议支持对接 Redis 或 `@sunxjs/cache` 实现分布式限流。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `limit` | `number`（必填） | — | 单窗口内允许的最大请求数（正整数） |
| `windowMs` | `number` | `60_000` | 窗口时长（毫秒） |
| `keyGenerator` | `(ctx) => string \| Promise<string>` | `ctx.ip ?? "global"` | 限流维度键（可按用户 ID、API Key、租户或 IP 维度） |
| `skip` | `(ctx) => boolean \| Promise<boolean>` | `undefined` | 返回 `true` 时跳过限流检查 |
| `store` | `RateLimitStore` | 有界内存存储 | 自定义后端：`consume(key, windowMs) => { count, resetAt }` |
| `maxEntries` | `number` | `10_000` | 默认内存存储的最大键数 |
| `headers` | `boolean` | `true` | 是否下发 `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` |
| `message` | `string` | `"Too Many Requests"` | 超限时抛出 `TooManyRequestsError` 的提示文本 |

超限时抛出 `TooManyRequestsError`（`429`），自动附带 `Retry-After` 与 `RateLimit-*` 头：

```ts
import { rateLimit, type RateLimitStore } from "@sunxjs/http";

// 分布式自定义存储示例（对接 Redis 原子 INCR + PEXPIRE）
const redisRateLimitStore: RateLimitStore = {
  async consume(key, windowMs) {
    const bucketKey = `rl:${key}`;
    const count = await redis.incr(bucketKey);
    let ttl = await redis.pttl(bucketKey);
    if (count === 1 || ttl < 0) {
      await redis.pexpire(bucketKey, windowMs);
      ttl = windowMs;
    }
    return { count, resetAt: Date.now() + ttl };
  },
};

const apiRateLimit = rateLimit({
  limit: 120,
  windowMs: 60_000,
  store: redisRateLimitStore,
  keyGenerator: (ctx) => ctx.get(CURRENT_USER)?.id ?? ctx.ip ?? "anonymous",
  skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
});
```

### 5. `bodyLimit(options)`

全局或路由级请求体大小限制中间件：优先依据 `Content-Length` 零读取快拒；对 `chunked` 或缺少 `Content-Length` 的请求体克隆流做有界字节计数，**不消费原始 `ctx.request`**，完全兼容下游 Schema 校验与处理器读取，超限时抛出 `HttpError(413)`。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxBytes` | `number`（必填） | — | 允许的最大请求体字节数（正整数） |
| `message` | `string` | `"Request body exceeds limit"` | 超限时返回 `413` 的错误消息 |

```ts
bodyLimit({ maxBytes: 1024 * 1024 }); // 1 MiB
```

### 6. `etag(options?)`

遵循 RFC 9110 的 SHA-256 ETag 与 `If-None-Match` 条件协商中间件：对 `GET` / `HEAD` 的 2xx 可缓存响应计算确定性 ETag（自动跳过 SSE 流、`Cache-Control: no-store` 与超限响应）；命中 `If-None-Match` 时返回 `304 Not Modified`，剥离响应体并保留 `ETag`、`Cache-Control`、`Vary` 与 `Set-Cookie` 等关键头。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `weak` | `boolean` | `true` | 是否生成弱 ETag（`W/"..."`） |
| `maxBytes` | `number` | `5_242_880`（5 MiB） | 计算哈希的最大响应体字节数，超限自动跳过不缓冲 |

```ts
etag({ weak: true, maxBytes: 2 * 1024 * 1024 });
```

### 7. `healthCheck(options?)`

K8s 友好探针中间件，响应 `GET` 与 `HEAD` 请求并自动下发 `Cache-Control: no-store`：

- **`livenessPath`（默认 `"/livez"`）**：始终返回 `200 {"status":"ok"}`，且被 `HttpServer` 自动识别并在 `draining` 排空期豁免，避免 kubelet 在优雅停机期间误杀容器。
- **`readinessPath`（默认 `"/readyz"`）**：并行执行所有 `checks` 并受单检查 `timeoutMs` 约束；全部通过返回 `200`，任一返回 `false`、抛错或超时返回 `503` 及各检查项详情；在 `draining` 排空期由框架门控直接返回 `503`，触发负载均衡迅速摘流。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `livenessPath` | `string \| false` | `"/livez"` | 存活探针路径；传 `false` 禁用 |
| `readinessPath` | `string \| false` | `"/readyz"` | 就绪探针路径；传 `false` 禁用 |
| `checks` | `Record<string, () => void \| boolean \| Promise<void \| boolean>>` | `{}` | 就绪检查集合，返回 `false` 或抛异常即判定不健康 |
| `timeoutMs` | `number` | `5_000` | 单项检查超时上限（毫秒） |

```ts
healthCheck({
  livenessPath: "/livez",
  readinessPath: "/readyz",
  timeoutMs: 3_000,
  checks: {
    database: async () => await db.ping(),
    cache: async () => await cache.ping(),
  },
});
```

## HTTP 状态码与 9 个快捷错误类

### `HttpStatus` 与 `HttpStatusText`

`@sunxjs/http` 导出完整的 IANA 标准状态码常量 `HttpStatus` 与对应 RFC Reason Phrase 映射表 `HttpStatusText`（其中 413 保留 `CONTENT_TOO_LARGE` / `PAYLOAD_TOO_LARGE`，422 保留 `UNPROCESSABLE_CONTENT` / `UNPROCESSABLE_ENTITY`）：

```ts
import { HttpError, HttpStatus, HttpStatusText } from "@sunxjs/http";

throw new HttpError(HttpStatus.PAYMENT_REQUIRED, "Subscription expired", {
  code: "BILLING_REQUIRED",
  details: { plan: "pro" },
  headers: { "x-billing-portal": "https://billing.example.com" },
});
```

### 9 个语义化快捷子类

`HttpError` 要求状态码为 `400`–`599` 的整数，接受可选的 `{ cause?, details?, headers?, expose?, code? }`。常见场景直接使用 9 个快捷错误类：

| 错误类 | 状态码 | 默认 `expose` | 典型用途 |
| --- | --- | --- | --- |
| `BadRequestError` | `400` | `true` | 参数语法或业务前置条件非法 |
| `UnauthorizedError` | `401` | `true` | 未认证、Token 缺失或已过期 |
| `ForbiddenError` | `403` | `true` | 已认证但无权限访问目标资源 |
| `NotFoundError` | `404` | `true` | 资源不存在 |
| `ConflictError` | `409` | `true` | 唯一键冲突、并发版本冲突 |
| `UnprocessableEntityError` | `422` | `true` | 语法合法但违背领域业务规则 |
| `TooManyRequestsError` | `429` | `true` | 触发限流或配额耗尽 |
| `InternalServerError` | `500` | `false` | 服务端内部异常（向客户端隐藏原始细节，仅服务端日志保留） |
| `ServiceUnavailableError` | `503` | `true` | 下游依赖熔断或服务维护中 |

:::info `@sunxjs/http` 异常体系

`@sunxjs/http` 通过强类型异常类区分运行时错误与启动期定义错误：
- `HttpError`（含 9 个状态码快捷子类）：携带 `status`、`expose`、`details`、`headers` 以及可选的业务自定义 `code?: string`
- `HttpValidationError`：继承自 `HttpError`（`status: 400`），携带裁剪后的 `issues` 列表
- `HttpDefinitionError`：路由冲突、非法 Cookie 安全前缀或模块装配定义错误
- `HttpShutdownTimeoutError`：HTTP 排空超时错误（携带 `phase`、`timeoutMs`）

各包异常体系规范见 [错误、事件与日志契约](/reference/conventions)。

:::

## 自定义可注入 `ErrorFilter`

`@sunxjs/http` 的错误处理只有一个统一扩展点：继承 `ErrorFilter` 并重写 `handleError(error, ctx)`。

默认 `ErrorFilter` 行为如下：
1. 若抛出的是 `Response` 实例，直接原样返回；
2. 若是 `HttpError`（含 9 个快捷子类与 `HttpValidationError`）：
   - 当 `error.expose === false` 时，通过注入的 `Logger` 以 `event: "http.error.hidden"` 记录原始异常，响应中只输出标准状态文本；
   - 输出 JSON `{ statusCode, message, details? }`，并合并 `error.headers`；
   - 若构造 `super(logger, { includeCode: true })` 且 `HttpError` 上设置了自定义 `code`，则同步输出 `code` 字段；
3. 其他未知异常：以 `event: "http.error.unhandled"` 记录错误日志，返回通用 `500 Internal Server Error`。

### 在中间件链内映射领域错误

由于 `ErrorFilter` 位于中间件链最内层终端内，你可以将自定义过滤器注册为普通 class Provider，注入 `LOGGER` 或其他服务，在其中统一把业务 `DomainError` 转换为 HTTP 响应——此时外层的日志中间件、OpenTelemetry Span、CORS 头与 `CookieJar` 全部照常生效：

```ts
import { Injectable, LOGGER, defineModule, type Logger } from "@sunxjs/core";
import {
  ErrorFilter,
  HttpModule,
  HttpStatus,
  HttpValidationError,
  type HttpContext,
} from "@sunxjs/http";

export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number = HttpStatus.UNPROCESSABLE_ENTITY,
  ) {
    super(message);
  }
}

@Injectable(LOGGER)
export class AppErrorFilter extends ErrorFilter {
  constructor(private readonly logger: Logger) {
    // 开启 includeCode，当 HttpError 带有业务自定义 code 时自动输出 code 字段
    super(logger, { includeCode: true });
  }

  override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    if (error instanceof DomainError) {
      return ctx.json(
        {
          statusCode: error.httpStatus,
          code: error.code,
          message: error.message,
        },
        { status: error.httpStatus },
      );
    }

    if (error instanceof HttpValidationError) {
      return ctx.json(
        {
          statusCode: 400,
          code: "VALIDATION_FAILED",
          message: error.message,
          issues: error.issues,
        },
        { status: 400 },
      );
    }

    // 其余错误交由框架默认规则处理
    return super.handleError(error, ctx);
  }
}

const errorModule = defineModule({
  name: "Errors",
  providers: [AppErrorFilter],
});

const rootModule = defineModule({
  name: "Root",
  imports: [
    errorModule,
    HttpModule.forRoot({
      onError: AppErrorFilter,
    }),
  ],
});
```

:::warning `onError` 的注册约束

`HttpModuleOptions.onError` 必须传入继承自 `ErrorFilter` 的类本身，并且该类须在应用依赖图中**恰好一个模块**内注册为 class Provider。如果未注册、或在多个模块中重复声明，启动期会立即抛出 `HttpDefinitionError`。若自定义 `ErrorFilter` 自身在运行期抛错，框架会安全记录 `event: "http.errorFilter.failed"` 并回退通用 500 JSON，不会中断连接。

:::
