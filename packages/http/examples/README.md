# @sunxjs/http examples

每个文件只演示一个场景。`_shared.ts` 只是示例用的启动/关闭辅助函数；`basic.ts` 展示了完整的 `HttpFactory.create()` + `HttpModule` 接线，可直接复制到项目。

## 准备

从仓库根目录执行：

```sh
bun install --frozen-lockfile
bun run build
bun test --cwd packages/http --timeout 10000 -t DOC-05 ./qa/contract-repros.ts
```

最后一条命令会编译并运行 [README 状态映射示例](../README.md#从函数式路由到状态映射)，检查 200、201、202 的正文，不占用端口。

除 `define-controller.ts`（纯函数式控制器）外，使用类构造函数注入或装饰器元数据的示例建议开启 Transform preload。以下命令均从仓库根目录运行：

```sh
bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/routing.ts
```

默认端口为 `3000`；可设置 `PORT` 改端口。多个服务器示例请一次运行一个，或使用不同端口。`basic.ts` 与 `_shared.ts` 都使用统一的 `HttpFactory.create()` + `app.listen()` 启动，并开启 `shutdownHooks: true` 自动优雅关闭。

## 示例索引

| 文件 | 场景 | 运行方式 | 快速验证 |
|---|---|---|---|
| `basic.ts` | 最小 HTTP GET/POST、自动发现、优雅关闭 | `bun --cwd packages/http example` | `curl localhost:3000/` |
| `routing.ts` | 路由前缀、参数、query、201、响应头、204、Response、redirect | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/routing.ts` | `curl localhost:3000/api/v1/items/1` |
| `middleware.ts` | 全局/Controller 中间件、`ctx.state`、鉴权错误 | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/middleware.ts` | `curl -H 'x-token: secret' localhost:3000/secure` |
| `validation.ts` | Zod 校验 params/query/body、`RouteContext<S>` 顶层字段 | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/validation.ts` | `curl -X POST -H 'content-type: application/json' -d '{"name":"Ada","age":37}' localhost:3000/users` |
| `errors.ts` | `HttpError`、`HttpStatus`、`expose:false`、抛 Response、未知错误 | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/errors.ts` | `curl -i localhost:3000/errors/teapot` |
| `error-filter.ts` | 可注入的 `ErrorFilter` 类、`super.handleError` 回退、容器解析依赖 | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/error-filter.ts` | `curl -i localhost:3000/domain-filter/conflict` |
| `cookies.ts` | 请求 Cookie 读取、`getAll()`、HMAC-SHA256 签名 Cookie 与密钥轮换、删除 | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/cookies.ts` | `curl -c /tmp/jar -b /tmp/jar localhost:3000/cookies/login` |
| `sse.ts` | `SseStream`、心跳、定时发送、关闭清理 | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/sse.ts` | `curl -N localhost:3000/events/ticks` |
| `sse-generator.ts` | `AsyncIterable<SseEvent>` 生成器式 SSE | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/sse-generator.ts` | `curl -N localhost:3000/events/numbers` |
| `websocket.ts` | Gateway upgrade 鉴权、open/message/close | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/websocket.ts` | 用 WebSocket 客户端连接 `ws://localhost:3000/chat?token=demo` |
| `scope.ts` | 请求作用域与 Scoped Provider | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/scope.ts` | 连续两次 `curl localhost:3000/scope` |
| `timeout.ts` | 全局超时、路由 `timeout: 0`、abort signal | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/timeout.ts` | `curl -i localhost:3000/timeout/slow` |
| `define-controller.ts` | 函数式控制器 `defineController`（含依赖注入与路径参数推导） | `bun packages/http/examples/define-controller.ts` | `curl localhost:3000/items/1` |
| `metadata.ts` | `createMetadataKey` / `SetMetadata` 与 `ctx.route.metadata` | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/metadata.ts` | `curl localhost:3000/metadata` |
| `modules.ts` | 以业务模块为单位注册 @Controller/@WebSocket | `bun --cwd packages/http --preload @sunxjs/transform/preload ./examples/modules.ts` | `curl localhost:3000/discovered` |

> `basic.ts` 是唯一完整展开 `HttpFactory.create()` + `HttpModule` 接线的示例；其余示例通过 `_shared.ts` 复用启动/关闭流程。

## 补充

- 示例中的 `controllers`/`gateways`/`middleware` 使用 bare token；`module` 由唯一的 class Provider 声明自动推断。需要 Controller 级中间件时使用 `{ controller, middleware }` 条目。若使用 `useValue`、工厂、alias，或同一 token 在多个模块都有 class 声明，仍需显式写 `module`。
- `modules.ts` 通过 `_shared.ts` 的 `imports` 接入业务模块。`modules: [feature]` 只限制自动发现的范围，不负责导入。未指定 `modules`、`controllers` 和 `gateways` 时，默认扫描整个应用依赖图。
- `defineModule` 的 `name` 是可选项，用于日志、`RouteInfo.module` 和诊断。`basic.ts` 省略了业务模块名，根模块名为 `Root`。
- `basic.ts` 同时包含 `SIGINT`/`SIGTERM` 优雅关闭；其余服务器示例通过 `_shared.ts` 复用同一流程。
- `validation.ts` 使用 Zod；Valibot、ArkType、TypeBox 和自定义 Adapter 的用法见 `@sunxjs/http` README。
- 生成 OpenAPI 文档见 [@sunxjs/openapi 示例](../../open-api/examples/basic.ts)。
