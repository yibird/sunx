# @sunxjs/http examples

每个文件只演示一个场景。`_shared.ts` 只是示例用的启动/关闭辅助函数；`basic.ts` 展示了完整的 `createApp` + `HttpModule` 接线，可直接复制到项目。

## 准备

从仓库根目录执行：

```sh
bun install
```

除 `describe.ts` 外，示例都使用构造函数注入或装饰器元数据，需要 Transform preload。以下命令均从仓库根目录运行：

```sh
bun --preload @sunxjs/transform/preload packages/http/examples/<file>.ts
```

默认端口为 `3000`；可设置 `PORT` 改端口。多个服务器示例请一次运行一个，或使用不同端口。`basic.ts` 与 `_shared.ts` 都使用统一的 `HttpFactory.create()` + `app.listen()` 启动，并开启 `shutdownHooks: true` 自动优雅关闭。

## 示例索引

| 文件 | 场景 | 运行方式 | 快速验证 |
|---|---|---|---|
| `basic.ts` | 最小 HTTP GET/POST、`modules` 注册、优雅关闭 | `bun --cwd packages/http example` | `curl localhost:3000/` |
| `routing.ts` | 路由前缀、参数、query、201、响应头、204、Response、redirect | `bun --preload @sunxjs/transform/preload packages/http/examples/routing.ts` | `curl localhost:3000/api/v1/items/1` |
| `middleware.ts` | 全局/Controller 中间件、`ctx.state`、鉴权错误 | `bun --preload @sunxjs/transform/preload packages/http/examples/middleware.ts` | `curl -H 'x-token: secret' localhost:3000/secure` |
| `validation.ts` | Zod 校验 params/query/body、`Input<S>` 顶层字段 | `bun --preload @sunxjs/transform/preload packages/http/examples/validation.ts` | `curl -X POST -H 'content-type: application/json' -d '{"name":"Ada","age":37}' localhost:3000/users` |
| `errors.ts` | `HttpError`、`HttpStatus`、`expose:false`、抛 Response、未知错误 | `bun --preload @sunxjs/transform/preload packages/http/examples/errors.ts` | `curl -i localhost:3000/errors/teapot` |
| `error-filter.ts` | 可注入的 `ErrorFilter` 类、`super.handleError` 回退、容器解析依赖 | `bun --preload @sunxjs/transform/preload packages/http/examples/error-filter.ts` | `curl -i localhost:3000/domain-filter/conflict` |
| `cookies.ts` | 请求 Cookie 读取、`getAll()`、HMAC-SHA256 签名 Cookie 与密钥轮换、删除 | `bun --preload @sunxjs/transform/preload packages/http/examples/cookies.ts` | `curl -c /tmp/jar -b /tmp/jar localhost:3000/cookies/login` |
| `cors-and-security.ts` | 内置 `cors`、`csrf`、`securityHeaders`、`bodyLimit`、`rateLimit`、`etag`、`healthCheck` | `bun --preload @sunxjs/transform/preload packages/http/examples/cors-and-security.ts` | `curl -i -H 'Origin: http://localhost:5173' localhost:3000/api/profile` |
| `sse.ts` | `SseStream`、心跳、定时发送、关闭清理 | `bun --preload @sunxjs/transform/preload packages/http/examples/sse.ts` | `curl -N localhost:3000/events/ticks` |
| `sse-generator.ts` | `AsyncIterable<SseEvent>` 生成器式 SSE | `bun --preload @sunxjs/transform/preload packages/http/examples/sse-generator.ts` | `curl -N localhost:3000/events/numbers` |
| `websocket.ts` | Gateway upgrade 鉴权、open/message/close | `bun --preload @sunxjs/transform/preload packages/http/examples/websocket.ts` | 用 WebSocket 客户端连接 `ws://localhost:3000/chat?token=demo` |
| `scope.ts` | 请求作用域与 Scoped Provider | `bun --preload @sunxjs/transform/preload packages/http/examples/scope.ts` | 连续两次 `curl localhost:3000/scope` |
| `timeout.ts` | 全局超时、路由 `timeoutMs: 0`、abort signal | `bun --preload @sunxjs/transform/preload packages/http/examples/timeout.ts` | `curl -i localhost:3000/timeout/slow` |
| `define-controller.ts` | 不使用方法装饰器的 `defineController` 写法 | `bun --preload @sunxjs/transform/preload packages/http/examples/define-controller.ts` | `curl localhost:3000/items/1` |
| `metadata.ts` | `createMetadataKey` / `SetMetadata` 与 `ctx.route.metadata` | `bun --preload @sunxjs/transform/preload packages/http/examples/metadata.ts` | `curl localhost:3000/metadata` |
| `modules.ts` | 以业务模块为单位注册 @Controller/@WebSocket | `bun --preload @sunxjs/transform/preload packages/http/examples/modules.ts` | `curl localhost:3000/discovered` |
| `describe.ts` | 不启动服务器，读取路由描述 | `bun packages/http/examples/describe.ts` | 直接查看终端输出 |

> `basic.ts` 是唯一完整展开 `createApp` + `HttpModule` 接线的示例；其余示例通过 `_shared.ts` 复用启动/关闭流程。

## 补充

- 示例中的 `controllers`/`gateways`/`middleware` 使用 bare token；`module` 由唯一的 class Provider 声明自动推断。需要 Controller 级中间件时使用 `{ controller, middleware }` 条目。若使用 `useValue`、工厂、alias，或同一 token 在多个模块都有 class 声明，仍需显式写 `module`。
- `modules.ts` 展示 `modules: [feature]`：模块会被导入，其中带 `@Controller`/`@WebSocket` 的 class Provider 会自动注册；不会隐式扫描任意模块。
- `defineModule` 的 `name` 是可选项，只用于日志、`RouteInfo.module` 和诊断；`basic.ts` 特意省略了它。
- `basic.ts` 同时包含 `SIGINT`/`SIGTERM` 优雅关闭；其余服务器示例通过 `_shared.ts` 复用同一流程。
- `validation.ts` 使用 Zod；Valibot、ArkType、TypeBox 和自定义 Adapter 的用法见 `@sunxjs/http` README。
- OpenAPI 生成不在本目录，见 `@sunxjs/open-api/examples`。
