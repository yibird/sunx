# 异常过滤器

HTTP 应用中所有未捕获的异常——无论来自路由处理器、输入校验、前置中间件还是请求超时——最终都会进入统一且可故障隔离的异常处理管线。`@sunxjs/http` 通过语义化 `HttpError` 层次结构与可依赖注入的 `ErrorFilter` 类提供确定性的错误响应格式，无需额外装饰器或反射元数据。

---

## 记录最终状态

`ErrorFilter` 决定错误响应。过滤器需要转交错误头时，可使用 `error.toHeaders()`（`error` 为 `HttpError`），得到可直接传给 `ResponseInit` 的独立副本。

下游中间件抛错时，外层 `await next()` 后的代码可能不执行。要记录最终状态而不参与映射，可设置：

```ts
import { HttpModule } from "@sunxjs/http";

HttpModule.forRoot({
  onSettled({ method, route, status, durationMs, aborted, requestId }) {
    console.info({ method, route, status, durationMs, aborted, requestId });
  },
});
```

注入和真实 HTTP 对每次分发至多通知一次。`route` 为匹配的路径模板，未匹配时为 `undefined`；`requestId` 读取最终响应的 `X-Request-Id`。客户端先取消时 `aborted` 为 `true`、`status` 为 `null`；接口超时则记录实际映射状态（默认 504）。回调只取得冻结快照，不等待其 Promise，也不等流结束或套接字写完。

路由注册冲突发生在启动期，不经过请求过滤器。`Route collision` 会列出双方的控制器、处理器和模块名。两个模块都自动生成同名控制器时，给 `defineModule` 设置不同的 `name` 便于定位。`/users/:id` 和 `/users/:userId` 对同一 HTTP 方法仍然冲突；应调整实际路径或去掉重复注册。

## 默认异常管线

请求进入路由执行链后，异常按如下路径收口：

1. **原样透传 `Response`**：如果抛出的是标准 Web `Response` 实例，默认 `ErrorFilter` 直接原样返回。
2. **结构化 `HttpError`**：如果是 `HttpError`（含 9 个状态码快捷子类与 `HttpValidationError`）：
   - 当 `expose === false` 时，通过注入的 `Logger` 以 `event: "http.error.hidden"` 记录原始异常，客户端仅收到标准状态文本（如 `"Internal Server Error"`），避免泄露内部堆栈或数据库细节；
   - 仅当 `expose === true` 时返回原始消息和可选 `details`；此时若开启 `includeCode: true`，还会输出已设置的业务错误码 `code`；
   - 两种模式都合并 `error.headers`，因此响应头只应包含可公开的信息。
3. **未知异常兜底**：其他任意抛出值（如普通 `Error` 或非对象值）均以 `event: "http.error.unhandled"` 记录日志，并返回通用 `500 Internal Server Error` JSON。

```ts
import { HttpError, HttpStatus } from "@sunxjs/http";

// 构造自定义状态码与结构化错误载荷
throw new HttpError(HttpStatus.PAYMENT_REQUIRED, "Subscription expired", {
  code: "BILLING_REQUIRED",                                     // 需在 ErrorFilter 开启 includeCode: true 才会输出到 JSON
  details: { plan: "pro", expiredAt: "2026-01-01T00:00:00Z" },  // 可选结构化详情（必须可 JSON 序列化）
  headers: { "x-billing-portal": "https://billing.example.com" }, // 合并到错误响应头
  expose: true,                                                 // 是否向客户端透传 message（默认 true）
  cause: originalError,                                         // 保留原始错误链用于日志排障
});
```

### `HttpErrorOptions` 参数说明

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `code` | `string \| undefined` | `undefined` | 业务自定义错误码（开启 `ErrorFilterOptions.includeCode` 后写入 JSON） |
| `details` | `unknown` | `undefined` | 附带给客户端的结构化错误详情（原样序列化为 `details`） |
| `headers` | `Bun.HeadersInit \| undefined` | `undefined` | 附加到错误响应的 HTTP 响应头（默认自动补 `application/json; charset=utf-8`） |
| `expose` | `boolean` | `true`（`InternalServerError` 为 `false`） | 为 `false` 时记录原始异常，响应体只含 `statusCode` 和标准 `message`，不输出 `details` 或 `code` |
| `cause` | `unknown` | `undefined` | 底层原因异常，传递给标准 `Error` 构造函数 |

:::info 状态码合法范围

`HttpError` 构造函数强制要求 `status` 为 `400`–`599` 的整数；传入超出范围的值会立即抛出 `RangeError`。

:::

---

## HTTP 状态码（`HttpStatus` 与 `HttpStatusText`）

`@sunxjs/http` 导出完整的 IANA 标准状态码常量 `HttpStatus` 与对应 RFC Reason Phrase 映射表 `HttpStatusText`（其中 413 保留 `CONTENT_TOO_LARGE` / `PAYLOAD_TOO_LARGE`，422 保留 `UNPROCESSABLE_CONTENT` / `UNPROCESSABLE_ENTITY`）。

:::info `@sunxjs/http` 异常体系

`@sunxjs/http` 通过强类型异常类区分运行时错误与启动期定义错误：

- `HttpError`（含 9 个状态码快捷子类）：携带 `status`、`expose`、`details`、`headers` 以及可选的业务自定义 `code?: string`
- `HttpValidationError`：继承自 `HttpError`（`status: 400`），携带裁剪后的 `issues` 列表
- `HttpDefinitionError`：路由冲突、非法 Cookie 安全前缀或模块装配定义错误
- `HttpShutdownTimeoutError`：HTTP 排空超时错误（携带 `phase`、`timeout`）

各包异常体系规范见 [错误、事件与日志契约](/reference/conventions)。

:::

---

## 内置 HTTP 错误子类

`@sunxjs/http` 提供 9 个常用状态码快捷子类，以及输入校验专用的 `HttpValidationError`：

| 错误类 | 状态码 | 默认 `expose` | 典型场景 |
| --- | --- | --- | --- |
| `BadRequestError` | `400` | `true` | 请求参数语法或业务前置条件非法 |
| `UnauthorizedError` | `401` | `true` | 未登录、令牌缺失、过期或签名无效 |
| `ForbiddenError` | `403` | `true` | 已认证但缺乏角色、权限或资源访问策略 |
| `NotFoundError` | `404` | `true` | 目标资源不存在 |
| `ConflictError` | `409` | `true` | 唯一键冲突或乐观锁版本冲突 |
| `UnprocessableEntityError` | `422` | `true` | 格式合法但违反领域业务规则 |
| `TooManyRequestsError` | `429` | `true` | 触发限流或配额耗尽 |
| `InternalServerError` | `500` | `false` | 服务端内部错误（隐藏内部细节，仅记录服务端日志） |
| `ServiceUnavailableError` | `503` | `true` | 下游依赖熔断、排空停机或维护中 |
| `HttpValidationError` | `400` | `true` | 路由输入校验失败；继承 `HttpError`，携带 `issues` 与 `details: { issues }` |

```ts
import {
  ConflictError,
  Controller,
  Get,
  InternalServerError,
  NotFoundError,
  Post,
  type HttpContext,
} from "@sunxjs/http";

@Controller("/users")
export class UsersController {
  @Get("/:id")
  findOne(ctx: HttpContext<{ readonly id: string }>) {
    if (ctx.params.id === "0") {
      // 返回 404，响应体：{ statusCode: 404, message: "User not found" }
      throw new NotFoundError("User not found");
    }
    return { id: ctx.params.id };
  }

  @Post("/")
  create() {
    const emailTaken = true;
    if (emailTaken) {
      // 返回 409，并携带业务错误码与结构化细节
      throw new ConflictError("Email already registered", {
        code: "EMAIL_CONFLICT",
        details: { field: "email" },
      });
    }
    // 默认 expose: false，客户端只看到 "Internal Server Error"，原因写入日志
    throw new InternalServerError("Database pool exhausted", {
      cause: new Error("ECONNREFUSED"),
    });
  }
}
```

---

## 自定义可注入 `ErrorFilter`

当需要将领域异常、第三方错误或 `HttpValidationError` 映射为统一的 API 错误信封时，继承 `ErrorFilter` 并重写 `handleError(error, ctx)`。

`ErrorFilter` 是标准的 `@sunxjs/core` DI Class Provider：你可以注入 `LOGGER`、指标采集器或任意配置服务，然后通过 `HttpModule.forRoot({ onError: GlobalErrorFilter })` 挂载。

```ts
import { Injectable, LOGGER, defineModule, type Logger } from "@sunxjs/core";
import {
  ErrorFilter,
  HttpModule,
  HttpStatus,
  HttpValidationError,
  type HttpContext,
} from "@sunxjs/http";

// 业务领域异常示例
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
export class GlobalErrorFilter extends ErrorFilter {
  constructor(private readonly logger: Logger) {
    // 传入 logger 并开启 includeCode，使 HttpError 的 code 字段自动输出到 JSON
    super(logger, { includeCode: true });
  }

  override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    // 1. 将领域异常映射为统一 JSON 信封
    if (error instanceof DomainError) {
      this.logger.warn("Domain error", {
        code: error.code,
        path: ctx.path,
        method: ctx.method,
      });
      return ctx.json(
        {
          statusCode: error.httpStatus,
          code: error.code,
          message: error.message,
        },
        { status: error.httpStatus },
      );
    }

    // 2. 为输入校验错误附加自定义业务错误码
    if (error instanceof HttpValidationError) {
      return ctx.json(
        {
          statusCode: 400,
          code: "VALIDATION_ERROR",
          message: error.message,
          details: { issues: error.issues },
        },
        { status: 400 },
      );
    }

    // 3. 其余异常交回框架默认规则（保留 expose、headers、隐藏 500 与日志记录）
    return super.handleError(error, ctx);
  }
}

const errorsModule = defineModule({
  name: "ErrorsModule",
  providers: [GlobalErrorFilter], // 必须在应用依赖图中恰好一个模块内注册
});

export const AppModule = defineModule({
  name: "AppModule",
  imports: [
    errorsModule,
    HttpModule.forRoot({
      onError: GlobalErrorFilter, // 传入 ErrorFilter 子类本身（非实例）
    }),
  ],
});
```

:::tip 为什么是 `handleError()` 而非 `catch()`？

`@sunxjs/http` 使用单层 `ErrorFilter` 基类（无额外 `@Catch()` 反射层），重写方法命名为 `handleError(error: unknown, ctx: HttpContext): Response | Promise<Response>`，避免与 JavaScript 保留字冲突并保持与 `HttpServer` 调用链的零反射直连。

:::

:::warning `onError` 的模块注册约束

`HttpModule.forRoot({ onError })` 传入的类必须继承自 `ErrorFilter`，并且在应用依赖图中**恰好一个模块**内注册为 class Provider。若未注册、在多个模块中重复声明，或解析出的实例不是 `ErrorFilter` 子类，启动期会立即抛出 `HttpDefinitionError`。

:::

---

## 故障隔离（Fail-Safe）保证

`HttpServer` 在外围调用 `ErrorFilter.handleError()` 时内置了三道安全兜底：

1. **过滤器返回非 `Response`**：框架记录 `event: "http.errorFilter.invalidResponse"`，并安全退回 `500 {"statusCode":500,"message":"Internal Server Error"}`。
2. **过滤器自身抛出异常**：框架记录 `event: "http.errorFilter.failed"`（包含原始 `method`、`path` 与异常对象），同样安全退回通用 `500` JSON，绝不会导致未处理拒绝或挂断进程。
3. **`CookieJar` 变更仍然提交**：即使请求因异常、校验失败或超时终止，框架仍会通过 `#safeCookies` 把前置中间件已写入的 Cookie 变更（例如 `@sunxjs/auth/http` 在 401 时触发的 `clearOnUnauthorized` 删 Cookie 指令）提交到最终错误响应上；若 Cookie 写入本身抛错，则记录 `event: "http.cookies.applyFailed"` 并保留原响应。

有关中间件执行顺序、类型化状态键以及 16 个官方独立 HTTP 中间件包，请参阅 [中间件](/web/middleware-and-errors)。
