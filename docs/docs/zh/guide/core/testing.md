# 测试

Sunx 的 `@sunxjs/testing` 包是一个**零第三方运行时依赖**的测试底座（仅依赖 `@sunxjs/core`，`@sunxjs/http` 为可选 `peerDependencies`）。它与 `bun:test` 或任意测试运行器解耦，提供从隔离单元测试、零端口 HTTP/Cookie 断言、随机端口真实 TCP/WS 服务，到虚拟时钟与事件断言的完整基础工具。

> 本篇作为入门主线介绍 `@sunxjs/testing` 的核心能力。各基础设施包的内存测试替身矩阵以及自定义驱动的 `/testing` 契约测试套件，请参阅参考文档 [测试与契约验证指南](/reference/testing)。

## 1. 隔离单元与模块测试

### `Test.createTestingModule()` 与 `createTestApp()`

有两种方式装配测试应用：

- **`Test.createTestingModule(rootOrMetadata)`**（链式 `TestingModuleBuilder`）：适合需要覆盖多个 Provider、整模块替换、自动 Mock 或定制时钟/日志的场景。
- **`createTestApp(rootOrMetadata, options?)`**：一步式快捷函数，内部委托给 `TestingModuleBuilder` 并直接返回 `Promise<TestingApp>`。

传入的对象形状决定装配模式：

- **传入 `@Module` 类、`defineModule()` 对象或 `DynamicModule`**：保留原始根模块引用，私有 Provider 也能像 `createApp(Root)` 一样直接通过 `app.get()` 读取。
- **传入内联 `TestingModuleMetadata`**（包含 `controllers` / `gateways` / `middleware` / `prefix` / `http`）：自动装配 `HttpModule.forRoot(...)` 并自动向容器注册 `TEST_CLOCK`。

### 覆盖 Provider、整模块替换与自动 Mock

| 构建器方法 | 作用 |
|---|---|
| `.overrideProvider(token)` | 链式支持 `.useValue(val)`、`.useClass(Ctor, { inject?, scope?, eager? })`、`.useFactory(fn, { inject?, scope?, eager? })`、`.useAlias(aliasToken)` |
| `.overrideModule(TargetModule).useModule(FakeModule)` | 在编译期将依赖图中的 `TargetModule` 整体替换为 `FakeModule`（也支持替换 `DynamicModule` 的基础模块） |
| `.useMocker(fn)` | 为未显式注册的非可选依赖提供兜底 Mock 工厂（返回 `undefined` 表示不接管） |
| `.useAutoMocker(custom?)` | 启用懒生成 Proxy Mock：未命中 `custom`（函数或 `Map`）时自动返回 `createAutoMock()` |
| `.useLogger(logger)` / `.useConfig(config)` / `.useClock(clock)` | 注入测试 Logger、配置或自定义 `TestClock` |
| `.compile({ start?, closeTimeout?, diagnostics? })` | 编译并执行 `init()`（可选 `start: true`），返回支持 `await using` 的 `TestingApp` |

```ts
import { expect, test } from "bun:test";
import { createToken, defineModule, Injectable } from "@sunxjs/core";
import { Test, createAutoMock, createSpy, createTestApp, type SpyFn } from "@sunxjs/testing";

const PAYMENT_GATEWAY = createToken<{ charge(amount: number): Promise<string> }>("PAYMENT_GATEWAY");
const AUDIT_LOG = createToken<{ record(event: string): void }>("AUDIT_LOG");

const RealDbModule = defineModule({
  name: "RealDb",
  providers: [{ provide: "DB_URL", useValue: "postgres://prod" }],
  exports: ["DB_URL"],
});
const FakeDbModule = defineModule({
  name: "FakeDb",
  providers: [{ provide: "DB_URL", useValue: "memory://test" }],
  exports: ["DB_URL"],
});

@Injectable("DB_URL", PAYMENT_GATEWAY, AUDIT_LOG)
class OrderService {
  constructor(
    private readonly dbUrl: string,
    private readonly gateway: { charge(amount: number): Promise<string> },
    private readonly audit: { record(event: string): void },
  ) {}

  async place(amount: number) {
    const receipt = await this.gateway.charge(amount);
    this.audit.record(`charged:${this.dbUrl}:${receipt}`);
    return receipt;
  }
}

const OrderModule = defineModule({
  name: "OrderModule",
  imports: [RealDbModule],
  providers: [
    OrderService,
    {
      provide: PAYMENT_GATEWAY,
      useValue: { charge: async () => "live_rcpt" },
    },
    // 注意：此处故意不注册 AUDIT_LOG，交由 .useAutoMocker() 自动接管
  ],
  exports: [OrderService],
});

test("overrides provider, replaces module, and auto-mocks missing dependency", async () => {
  // createSpy() 零依赖记录 calls / callCount / lastArgs
  const chargeSpy = createSpy().mockResolvedValue("mock_rcpt");

  await using app = await Test.createTestingModule(OrderModule)
    .overrideModule(RealDbModule)
    .useModule(FakeDbModule)
    .overrideProvider(PAYMENT_GATEWAY)
    .useValue({ charge: chargeSpy })
    // 未注册的 AUDIT_LOG 会自动生成一个缓存了 Spy 的 Proxy Mock
    .useAutoMocker()
    .compile();

  const orders = app.get(OrderService);
  expect(await orders.place(500)).toBe("mock_rcpt");
  expect(chargeSpy.callCount).toBe(1);
  expect(chargeSpy.lastArgs).toEqual([500]);

  const auditMock = app.get(AUDIT_LOG) as unknown as { record: SpyFn };
  expect(auditMock.record.lastArgs).toEqual(["charged:memory://test:mock_rcpt"]);
});

test("createTestApp offers a one-step shortcut", async () => {
  // 也可单独用 createAutoMock() 快速构造带默认覆写的局部 Mock 对象
  const gateway = createAutoMock<{ charge(amount: number): Promise<string> }>({
    charge: createSpy().mockResolvedValue("quick_rcpt"),
  });

  await using app = await createTestApp(OrderModule, {
    moduleOverrides: [{ target: RealDbModule, replacement: FakeDbModule }],
    overrides: [{ provide: PAYMENT_GATEWAY, useValue: gateway }],
    mocker: () => createAutoMock(),
  });

  expect(await app.get(OrderService).place(100)).toBe("quick_rcpt");
});
```

:::tip `createAutoMock()` 自动避开保留属性

`createAutoMock()` 的 Proxy 对 `Symbol` 以及 `then`、`catch`、`finally`、`onModuleInit`、`onApplicationBootstrap`、`onApplicationReady`、`onApplicationShutdown`、`onModuleDestroy`、`dispose`、`toJSON`、`valueOf` 一律返回 `undefined`，避免自动生成的 Mock 被误判为 Thenable 或容器生命周期目标。

:::

## 2. 零端口 HTTP / Cookie 测试与随机端口真实服务

### 零端口链式客户端：`request(app)` 与 `request.agent(app)`

`request(app)` 直接委托给 `app.inject()`（即 `HttpServer.fetch()`），**完全不占用 TCP 端口**。`request.agent(app)` 在此基础上维护持久化的 `CookieJar`（自动解析 `Set-Cookie` 并遵守 `Max-Age <= 0` 与过期 `Expires`）和默认请求头：

```ts
import { expect, test } from "bun:test";
import { Controller, Get, Post, json, type HttpContext } from "@sunxjs/http";
import { Test, request } from "@sunxjs/testing";

@Controller("/auth")
class AuthController {
  @Post("/login")
  login() {
    const headers = new Headers();
    headers.append("set-cookie", "sid=sess_01; Path=/; HttpOnly");
    return json({ ok: true }, { status: 200, headers });
  }

  @Get("/whoami")
  whoami(ctx: HttpContext) {
    return {
      cookie: ctx.headers.get("cookie") ?? "",
      auth: ctx.headers.get("authorization") ?? "",
    };
  }
}

test("tests HTTP routes and persistent session cookies with zero open ports", async () => {
  // 传入内联 controllers 自动装配 HttpModule.forRoot() 并注册 TEST_CLOCK
  await using app = await Test.createTestingModule({
    prefix: "/api",
    controllers: [AuthController],
  }).compile();

  // 会话型代理自动保存 Set-Cookie，并携带默认 Authorization 请求头
  const agent = request.agent(app).bearer("tok_demo");
  await agent.post("/api/auth/login").expectStatus(200).expectCookie("sid", "sess_01");

  const res = await agent
    .get("/api/auth/whoami")
    .expect(200)
    .expectHeader("content-type", /application\/json/);

  expect(res.json()).toEqual({ cookie: "sid=sess_01", auth: "Bearer tok_demo" });
});
```

### 真实 TCP / WebSocket 测试：`createTestServer(app)` / `app.listen(0)`

当你需要测试真实 HTTP 套接字、WebSocket 握手或 SSE 传输时，使用 `createTestServer(app)` 或 `app.listen(0)` 在系统随机空闲端口（`127.0.0.1:0`）上启动真实服务：

```ts
import { test } from "bun:test";
import { Test, createTestServer } from "@sunxjs/testing";
import { AppModule } from "./app.module.ts";

test("runs real TCP and WebSocket traffic on an ephemeral port", async () => {
  await using app = await Test.createTestingModule(AppModule).compile();

  // 等价于 await app.listen(0)；离开作用域自动释放端口（app.close() 也会自动回收）
  await using server = await createTestServer(app);

  // server 暴露 port、url、httpUrl(path?)、wsUrl(path?)、request()、agent()
  await server.request().get("/health").expectStatus(200);
  const ws = new WebSocket(server.wsUrl("/ws"));
  // ... 执行 WebSocket 断言
  ws.close();
});
```

## 3. 确定性虚拟时钟：`createTestClock()` / `TEST_CLOCK`

真实 `setTimeout` 会让测试既慢又脆弱。`@sunxjs/testing` 提供统一的 `TestClock`（DI Token 为 `TEST_CLOCK`，也挂在 `app.clock` 上），同时兼容三种签名：

- 作为函数调用 `clock()`：兼容 `@sunxjs/cache` 的 `MemoryStore({ clock })`。
- `clock.now()`：兼容 `@sunxjs/auth`、`@sunxjs/idempotency`、`@sunxjs/resilience`。
- `clock.now()` / `clock.monotonicNow()` / `clock.setTimeout()` / `clock.clearTimeout()`：兼容 `@sunxjs/queue` 的 `QueueClock`。

| 方法 | 说明 |
|---|---|
| `advance(ms)` | 推进虚拟时间指定毫秒数，按到期顺序执行期间触发的定时器 |
| `set(time)` | 设置墙钟时间（`number \| Date`）；若向前推进，同步推进单调时钟并执行到期定时器 |
| `runNextTimer()` | 仅触发最早到期的下一个定时器；队列为空时返回 `false` |
| `runAllTimers(maxIterations?)` | 执行全部待处理定时器（默认上限 `10_000`，防止无限自调度死循环） |
| `pendingTimers()` | 返回尚未触发的定时器数量 |
| `reset(initialTime?)` | 重置时间并清空所有待执行定时器 |

```ts
import { expect, test } from "bun:test";
import { createTestClock, TEST_CLOCK, Test, type TestClock } from "@sunxjs/testing";
import { Injectable } from "@sunxjs/core";

@Injectable(TEST_CLOCK)
class TokenService {
  constructor(private readonly clock: TestClock) {}

  issue(ttlMs: number) {
    return { expiresAt: this.clock.now() + ttlMs };
  }

  isExpired(expiresAt: number) {
    return this.clock.now() >= expiresAt;
  }
}

test("advances virtual time deterministically in 0ms", async () => {
  // 固定初始时间戳，确保测试在任何机器与时区下结果一致
  const clock = createTestClock(new Date("2026-01-01T00:00:00Z"));

  await using app = await Test.createTestingModule({
    providers: [TokenService, { provide: TEST_CLOCK, useValue: clock }],
  })
    .useClock(clock)
    .compile();

  const tokens = app.get(TokenService);
  const token = tokens.issue(60_000);
  expect(tokens.isExpired(token.expiresAt)).toBe(false);

  // 直接推进 60s，无需真实 sleep
  app.clock.advance(60_000);
  expect(tokens.isExpired(token.expiresAt)).toBe(true);
});
```

:::info 内联元数据 vs 现有模块中的 `TEST_CLOCK`

传入内联 `TestingModuleMetadata`（包含 `controllers` / `gateways` / `middleware` 等）时，`TestingModuleBuilder` 会自动注册 `{ provide: TEST_CLOCK, useValue: clock }`；如果传入的是已有的 `@Module` 或 `defineModule()` 对象，需要在该模块或 `overrideProvider(TEST_CLOCK)` 中显式提供 `TEST_CLOCK`。

:::

## 4. 事件断言：`app.eventsRecorder`

`TestingApp` 默认把 `app.events` 包装成 `createEventRecorder()` 并暴露为 `app.eventsRecorder`，无需手动挂监听器即可断言事件触发次数、负载内容或异步等待事件：

```ts
import { expect, test } from "bun:test";
import { defineModule, EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { Test } from "@sunxjs/testing";

interface AppEvents {
  "user.registered": { id: string; email: string };
  "user.deleted": { id: string };
}

@Injectable(EVENT_BUS)
class RegistrationService {
  constructor(private readonly events: EventBus<AppEvents>) {}

  register(id: string, email: string) {
    this.events.emit("user.registered", { id, email });
  }
}

const RegistrationModule = defineModule({
  name: "RegistrationModule",
  providers: [RegistrationService],
  exports: [RegistrationService],
});

test("records and asserts EventBus emissions", async () => {
  await using app = await Test.createTestingModule(RegistrationModule).compile<any, AppEvents>();

  app.get(RegistrationService).register("u_1", "alice@example.com");

  // 断言触发次数与谓词匹配
  app.eventsRecorder.expectEmitted("user.registered", 1);
  app.eventsRecorder.expectEmitted("user.registered", (p) => p.email === "alice@example.com");
  app.eventsRecorder.expectNotEmitted("user.deleted");

  // 对异步发出的事件，也可使用 waitFor(event, { timeoutMs?, predicate? })
  const latest = await app.eventsRecorder.waitFor("user.registered", {
    timeoutMs: 1_000,
    predicate: (p) => p.id === "u_1",
  });
  expect(latest.email).toBe("alice@example.com");
});
```

## 下一步

- 查看全部基础设施包（Cache、Storage、Queue、Email、Database、Logger、Schedule 等）的内存替身矩阵与自定义驱动 `/testing` 契约验证套件：[测试与契约验证指南](/reference/testing)
- 在 CI 中配合 `app.graph()` 断言模块架构边界：[诊断与错误](/guide/core/diagnostics)
