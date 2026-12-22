# 中间件

中间件是在路由处理器执行前后运行的洋葱模型拦截函数，适合处理日志记录、CORS、安全响应头、限流、请求体大小限制以及请求级上下文透传等横切逻辑。

## 洋葱模型与 DI 类中间件

每个中间件接收 `(ctx: HttpContext, next: HttpNext)` 并返回 `Response | Promise<Response>`。在 `await next()` 之前执行前置逻辑，之后可以读取或修改响应对象：

```ts
import { Injectable, LOGGER, type Logger } from "@sunxjs/core";
import type { HttpContext, HttpMiddleware, HttpNext } from "@sunxjs/http";

// 1. 函数式中间件：最轻量的写法
export async function timingMiddleware(ctx: HttpContext, next: HttpNext): Promise<Response> {
  const start = performance.now();
  // 调用 next() 进入内层中间件或路由处理器（每个中间件仅允许调用一次 next()）
  const res = await next();
  const elapsed = (performance.now() - start).toFixed(2);
  const headers = new Headers(res.headers);
  headers.set("x-response-time", `${elapsed}ms`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// 2. DI 类中间件：可注入任意模块可见的 Provider（如内建 LOGGER）
@Injectable(LOGGER)
export class RequestLoggerMiddleware implements HttpMiddleware {
  constructor(private readonly logger: Logger) {}

  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    this.logger.info("Incoming request", { method: ctx.method, path: ctx.path });
    const res = await next();
    this.logger.info("Request completed", {
      method: ctx.method,
      path: ctx.path,
      status: res.status,
    });
    return res;
  }
}
```

:::warning `next()` 只能调用一次

在同一个请求中重复调用 `next()` 会被管道拒绝，并抛出 `Error("next() called multiple times.")`。若想短路请求（例如鉴权失败或命中缓存），直接返回 `Response` 或抛出 `HttpError` 即可，无需调用 `next()`。

:::

## 四种 `MiddlewareInput` 形态

凡是接受 `middleware` 的位置（全局、控制器或路由），都支持以下四种输入形态：

| 形态 | 示例 | 说明 |
| --- | --- | --- |
| **函数**（`HttpMiddlewareFn`） | `timingMiddleware` | `(ctx, next) => Response \| Promise<Response>`，最适合无状态横切逻辑 |
| **对象**（`HttpMiddleware`） | `{ handle(ctx, next) { ... } }` 或 `cors()` | 包含 `handle` 方法的对象；所有内建中间件工厂均返回此形态 |
| **DI Token / 类**（`InjectionToken<HttpMiddleware>`） | `RequestLoggerMiddleware` | 从模块容器中解析实现了 `HttpMiddleware` 的类或 Token（须先注册到模块 `providers`） |
| **显式归属条目**（`MiddlewareEntry`） | `{ middleware: RequestLoggerMiddleware, module: AuditModule }` | 当多个模块注册了同一个中间件 Token 时，显式指定解析所属模块 |

## 三个挂载层级与执行顺序

中间件可挂载在三个层级，运行时按**由外到内进入、由内到外返回**的洋葱顺序执行：

```text
全局 (forRoot -> app.use)
  -> [可选：controllers 条目级 middleware]
    -> 控制器 (@Controller / @Middleware)
      -> 路由 (@Middleware)
        -> 处理器
      <- 路由
    <- 控制器
  <- [可选：controllers 条目级 middleware]
<- 全局
```

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { Controller, Get, HttpModule, Middleware } from "@sunxjs/http";
import { RequestLoggerMiddleware, timingMiddleware } from "./middleware.ts";

// Controller 局部中间件与方法级挂载
@Middleware(mw1, mw2) // 等价于 @Controller("/cats", { middleware: [mw1, mw2] })
@Controller("/cats")
export class CatsController {
  // 仅对该路由生效，位于控制器中间件之内
  @Middleware(mw3)
  @Get("/")
  list() {
    return ["Milo", "Luna"];
  }
}

@Module({
  imports: [
    HttpModule.forRoot({
      // 全局级（方式 A）：在 HttpModule.forRoot 中配置，最先执行
      middleware: [timingMiddleware, RequestLoggerMiddleware],
    }),
  ],
  providers: [RequestLoggerMiddleware, CatsController],
})
export class AppModule {}
```

```ts
// src/main.ts
import { HttpFactory } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";
import { extraGlobalMiddleware } from "./middleware.ts";

const app = await HttpFactory.create(AppModule);
// 全局级（方式 B）：追加在 forRoot({ middleware }) 之后；必须在 app.listen() / 路由编译前调用
app.use(extraGlobalMiddleware);
await app.listen(3000);
```

:::tip 多个 `@Middleware` 装饰器的叠加顺序

如果在同一个类或方法上叠加多个 `@Middleware(...)` 装饰器（如上方 `@Middleware(mwA)`、下方 `@Middleware(mwB)`），Sunx 会确保**书写位置靠上的中间件更先执行**（`mwA -> mwB`）。

:::

## 类型安全的请求级状态：`createStateKey`

中间件与路由处理器之间常需传递请求级数据（如 `requestId` 或当前用户）。使用 `createStateKey<T>` 创建强类型状态键，避免直接操作裸 `symbol` 或污染 `ctx.state`：

```ts
// src/state.ts
import { createStateKey, type HttpContext, type HttpNext } from "@sunxjs/http";

// 携带值类型 string 的唯一状态键
export const REQUEST_ID = createStateKey<string>("req.id");

export async function requestIdMiddleware(ctx: HttpContext, next: HttpNext): Promise<Response> {
  const id = ctx.headers.get("x-request-id") ?? Bun.randomUUIDv7();
  // 写入强类型请求级状态
  ctx.set(REQUEST_ID, id);
  const res = await next();
  const headers = new Headers(res.headers);
  headers.set("x-request-id", id);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
```

在控制器中通过 `ctx.get(REQUEST_ID)` 读取（类型为 `string | undefined`），也支持 `ctx.has(REQUEST_ID)` 与 `ctx.delete(REQUEST_ID)`。

## 官方独立 HTTP 中间件包

为保持 `@sunxjs/http` 核心最小化（仅内置路由、校验、Cookie 与 Session 等核心原语），Sunx 提供 16 个零第三方依赖的独立中间件包，按需安装即可：

| 包名 | 工厂函数 | 核心用途 |
| --- | --- | --- |
| `@sunxjs/http-cors` | `cors(options?)` | 处理 CORS 响应头与 `OPTIONS` 预检请求 |
| `@sunxjs/http-helmet` | `helmet(options?)` | 设置常见 HTTP 安全响应头（HSTS、CSP、Frame-Options 等） |
| `@sunxjs/http-csrf` | `csrf(options?)` | 校验 `Sec-Fetch-Site`、`Origin`/`Referer` 或 Double-Submit Cookie 防护跨站请求伪造 |
| `@sunxjs/http-body-limit` | `bodyLimit(options)` | 限制请求体最大字节数，超限返回 `413` |
| `@sunxjs/http-etag` | `etag(options?)` | 基于 SHA-256 生成 `ETag` 并在命中 `If-None-Match` 时返回 `304` |
| `@sunxjs/http-rate-limit` | `rateLimit(options)` | 基于时间窗口限流并输出 `RateLimit-*` / `Retry-After` 头，超限抛出 `429` |
| `@sunxjs/http-health` | `health(options?)` | 提供存活与就绪探针端点（排空期自动豁免 liveness），失败返回 `503` |
| `@sunxjs/http-timing` | `timing(options?)` | `Bun.nanoseconds()` 亚微秒级计时，输出 DevTools 原生可见的 `Server-Timing` 头 |
| `@sunxjs/http-static` | `serveStatic(options)` | `Bun.file()` 操作系统零拷贝静态文件与单页应用（SPA）托管 |
| `@sunxjs/http-msgpack` | `msgpack(options?)` | `application/msgpack` 负载解码与响应协商（标准 JSON 请求零 `Promise` 开销） |
| `@sunxjs/http-compress` | `compress(options?)` | 基于 Bun 1.5 原生 API 的 `zstd` / `br` / `gzip` / `deflate` 响应压缩 |
| `@sunxjs/http-ip-filter` | `ipFilter(options)` | 32 位 IPv4 与 128 位 `BigInt` IPv6 预编译掩码，纳秒级零正则 IP/CIDR 过滤 |
| `@sunxjs/http-webhook` | `webhook(options)` | `timingSafeEqual` 原始字节 Webhook 验签、多密钥轮换、防重放窗口与 `ctx.webhook` |
| `@sunxjs/http-proxy` | `proxy(options)` | Bun 原生 `fetch()` 零缓冲流式反向代理、RFC 9110 逐跳头剥离、`X-Forwarded-*`、`504` 超时与 SSRF 源锁定 |
| `@sunxjs/http-cache` | `cache(options?)` | `stale-while-revalidate` 响应缓存、自动弱 ETag/`304`、Single-Flight 防击穿与 `bun:sqlite` 持久化 |
| `@sunxjs/http-basic-auth` | `basicAuth(options)` | 启动期 SHA-256 预哈希与防用户枚举 `timingSafeEqual` HTTP 基本身份验证 |

关于全局中间件与 Controller 局部中间件的完整对比、进阶配置以及各 `@sunxjs/http-*` 包详解，请参阅 [中间件](/web/middleware-and-errors)；`ErrorFilter` 与 `HttpError` 映射请参阅 [异常过滤器](/web/exception-filters)。
