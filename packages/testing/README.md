# @sunxjs/testing

面向 `@sunxjs/core` 与 `@sunxjs/http` 的**零第三方运行时依赖**测试底座，与各基础设施包自带的 `@sunxjs/*/testing` 契约验证套件互补。

## 核心能力

- **`Test.createTestingModule()` / `createTestApp()`**：支持传入现有 `@Module` / `defineModule` / `DynamicModule` 或内联 `{ controllers, providers, gateways, middleware, prefix }`（自动装配 `@sunxjs/http`）。
- **编译期覆盖与自动 Mock**：链式 `.overrideProvider(token)`、`.overrideModule(target).useModule(replacement)`、`.useMocker(fn)`、`.useAutoMocker(custom?)`。
- **零端口链式 HTTP 客户端与会话代理**：`request(app)` 与 `request.agent(app)`，支持 `.get()/.post()/.query()/.set()/.bearer()/.cookie()/.send()/.graphql()` 与 `.expect()/.expectStatus()/.expectHeader()/.expectJson()/.expectText()/.expectCookie()`。
- **真实随机端口测试服**：`createTestServer(app)` 或 `app.listen(0)`，支持 WebSocket / SSE 真实握手测试与 `await using` 自动关停。
- **事件录制与统一虚拟时钟**：`app.eventsRecorder`（`createEventRecorder()`）与 `createTestClock()`（同时兼容 `@sunxjs/cache` 函数式时钟、`@sunxjs/auth` / `idempotency` / `resilience` 的 `{ now() }` 与 `@sunxjs/queue` 的 `QueueClock`）。
- **Spy 与 AutoMock**：`createSpy()` 与 `createAutoMock()`（自动屏蔽 `then` 与生命周期钩子，避免误判为 Thenable 或钩子）。

## 快速开始

```ts
import { expect, test } from "bun:test";
import { Test, request } from "@sunxjs/testing";
import { CatsController } from "./cats.controller";
import { CatsService } from "./cats.service";

test("GET /cats returns mocked list without opening a port", async () => {
  await using app = await Test.createTestingModule({
    controllers: [CatsController],
    providers: [CatsService],
  })
    .overrideProvider(CatsService)
    .useValue({ findAll: () => [{ id: "1", name: "Tom" }] })
    .compile();

  await request(app)
    .get("/cats")
    .expect(200, [{ id: "1", name: "Tom" }]);
});
```

## 命令

```bash
bun run --cwd packages/testing typecheck
bun run --cwd packages/testing test
```
