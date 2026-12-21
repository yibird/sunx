# 测试与契约验证指南

Sunx 从内核设计之初就把**零端口、零外部依赖、毫秒级确定性测试**作为一等公民：你可以使用零第三方运行时依赖的 `@sunxjs/testing` 测试底座完成模块覆盖、自动 Mock、链式 HTTP/Cookie 断言、事件录制与虚拟时钟控制，也可以在实现自定义存储/队列/邮件驱动时直接复跑各包自带的 `/testing` 契约验证套件。

## 1. 使用 `@sunxjs/testing` 测试底座（推荐）

`@sunxjs/testing` 是 Sunx 官方的一等测试包，**零第三方运行时依赖**（仅依赖 `@sunxjs/core`，`@sunxjs/http` 为可选 `peerDependencies`），与各基础设施包自带的 `@sunxjs/*/testing` 驱动契约套件**定位互补**，提供面向应用层单元测试与集成测试的完整工具链：

- **`Test.createTestingModule()` / `createTestApp()`**：支持传入现有 `@Module` / `defineModule` / `DynamicModule`（保留原始根模块引用，私有 Provider 可直接通过 `app.get()` 获取），也支持传入内联 `{ controllers, providers, gateways, middleware, prefix, http }` 元数据（自动装配 `@sunxjs/http` 并注册 `TEST_CLOCK`）。
- **编译期覆盖与自动 Mock**：链式 `.overrideProvider(token)`（`useValue` / `useClass` / `useFactory` / `useAlias`）、`.overrideModule(Target).useModule(Fake)`、`.useMocker(fn)` 与 `.useAutoMocker(custom?)`（基于 `createSpy()` / `createAutoMock()`，自动屏蔽 `then` 与生命周期钩子）。
- **零端口链式 HTTP 客户端与会话代理**：`request(app)` 与持久化 `CookieJar` 的 `request.agent(app)`，支持 `.get()/.post()/.query()/.set()/.bearer()/.basicAuth()/.cookie()/.send()/.graphql()/.remoteAddress()` 与 `.expect()/.expectStatus()/.expectHeader()/.expectJson()/.expectText()/.expectCookie()`。
- **真实随机端口测试服**：`createTestServer(app)` 或 `app.listen(0)` 绑定系统随机空闲端口（`127.0.0.1:0`），暴露 `port`、`url`、`httpUrl()`、`wsUrl()`、`request()`、`agent()`，适合 WebSocket / SSE 真实握手测试并支持 `await using` 自动关停。
- **事件录制与统一虚拟时钟**：`app.eventsRecorder`（`createEventRecorder()`）提供 `expectEmitted()` / `expectNotEmitted()` / `waitFor()`；`app.clock` / `TEST_CLOCK`（`createTestClock()`）同时兼容 `() => number`（`@sunxjs/cache`）、`{ now(): number }`（`@sunxjs/auth` / `idempotency` / `resilience`）与 `QueueClock`（`@sunxjs/queue`）。

### 示例 A：内联模块、Provider 覆盖与零端口 HTTP / Cookie 断言

```ts
import { describe, expect, test } from "bun:test";
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, json, type HttpContext } from "@sunxjs/http";
import { Test, request } from "@sunxjs/testing";

@Injectable()
class UsersService {
  findAll() {
    return [{ id: "u_real", name: "Alice" }];
  }
}

@Injectable(UsersService)
@Controller("/users")
class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get("/")
  list() {
    return this.users.findAll();
  }

  @Post("/login")
  login() {
    // 写入会话 Cookie，用于演示 request.agent() 自动持久化 CookieJar
    const headers = new Headers();
    headers.append("set-cookie", "sid=test_sid; Path=/; HttpOnly");
    return json({ ok: true }, { status: 200, headers });
  }

  @Get("/me")
  me(ctx: HttpContext) {
    return {
      cookie: ctx.headers.get("cookie") ?? "",
      auth: ctx.headers.get("authorization") ?? "",
    };
  }
}

describe("Users API", () => {
  test("overrides service and asserts HTTP & session cookies without opening a port", async () => {
    // 内联 controllers 自动装配 @sunxjs/http 并注册 TEST_CLOCK，支持 `await using` 自动释放
    await using app = await Test.createTestingModule({
      prefix: "/api",
      controllers: [UsersController],
      providers: [UsersService],
    })
      .overrideProvider(UsersService)
      .useValue({ findAll: () => [{ id: "u_mock", name: "Bob" }] })
      .compile();

    // 1. 零端口链式请求与 JSON 深度断言
    await request(app)
      .get("/api/users")
      .expect(200, [{ id: "u_mock", name: "Bob" }])
      .expectHeader("content-type", /application\/json/);

    // 2. 会话型 Agent 自动保存 Set-Cookie 并在后续请求携带 Authorization 与 Cookie
    const agent = request.agent(app).bearer("tok_demo");
    await agent.post("/api/users/login").expectStatus(200).expectCookie("sid", "test_sid");

    const me = await agent.get("/api/users/me").expect(200);
    expect(me.json()).toEqual({ cookie: "sid=test_sid", auth: "Bearer tok_demo" });
  });
});
```

### 示例 B：整模块替换、自动 Mock、事件录制、虚拟时钟与随机端口服务

```ts
import { expect, test } from "bun:test";
import { createToken, defineModule, EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import {
  Test,
  createTestApp,
  createTestClock,
  createTestServer,
  type SpyFn,
} from "@sunxjs/testing";

const DB = createToken<string>("DB");
const AUDIT = createToken<{ record(action: string): void }>("AUDIT");

const RealDbModule = defineModule({
  name: "RealDb",
  providers: [{ provide: DB, useValue: "postgres://prod" }],
  exports: [DB],
});
const FakeDbModule = defineModule({
  name: "FakeDb",
  providers: [{ provide: DB, useValue: "memory://test" }],
  exports: [DB],
});

@Injectable(DB, AUDIT, EVENT_BUS)
@Controller("/orders")
class OrdersController {
  constructor(
    private readonly db: string,
    private readonly audit: { record(action: string): void },
    private readonly events: EventBus<{ "order.created": { db: string } }>,
  ) {}

  @Get("/create")
  create() {
    this.audit.record("order.created");
    this.events.emit("order.created", { db: this.db });
    return { db: this.db };
  }
}

test("combines overrideModule, auto-mocker, eventsRecorder, TestClock, and TestServer", async () => {
  const clock = createTestClock(1_800_000_000_000);

  await using app = await Test.createTestingModule({
    imports: [RealDbModule],
    controllers: [OrdersController],
  })
    // 整模块替换：把真实数据库模块替换为内存假模块
    .overrideModule(RealDbModule)
    .useModule(FakeDbModule)
    // 自动 Mock：未显式注册的非可选依赖（AUDIT）自动生成 Spy Proxy
    .useAutoMocker()
    // 统一虚拟时钟：可通过 app.clock 或注入 TEST_CLOCK 获取
    .useClock(clock)
    .compile();

  // 启动随机空闲端口（127.0.0.1:0）真实 HTTP/WS 测试服，支持 WebSocket / SSE 真实握手
  await using server = await createTestServer(app);
  await server.request().get("/orders/create").expect(200, { db: "memory://test" });

  // 断言自动生成的 Spy 调用记录与录制到的事件
  const audit = app.get(AUDIT);
  expect((audit.record as unknown as SpyFn).lastArgs).toEqual(["order.created"]);
  app.eventsRecorder.expectEmitted("order.created", (p) => p.db === "memory://test");

  // 推进虚拟时钟（毫秒级、零等待）
  clock.advance(5_000);
  expect(clock.now()).toBe(1_800_000_005_000);

  // 也可以用一步式 createTestApp() 快捷创建测试应用
  await using quick = await createTestApp(RealDbModule, {
    overrides: [{ provide: DB, useValue: "memory://quick" }],
  });
  expect(quick.get(DB)).toBe("memory://quick");
});
```

:::tip `request(app).graphql()` 与 `app.listen(0)`

- `request(app).graphql(query, variables?, operationName?, path?)` 默认向 `/graphql` 发送 POST JSON 请求，便于链式断言 GraphQL 响应。
- 调用 `app.listen(0)` 与 `createTestServer(app)` 等价（当传入 `TestingApp` 时会登记到应用句柄中，在 `app.close()` / `await using` 退出时自动释放端口）。

:::

## 2. 使用 `overrides` 单元测试 DI 模块

`createApp(root, { overrides })` 允许在不修改生产模块定义的前提下，**仅针对当前测试应用实例**替换任意已注册的 Provider（无论它位于根模块还是深层子模块）：

- 每次 `createApp()` 创建完全隔离的容器实例，不会污染其他并发测试用例。
- `overrides` 在 `app.init()` 阶段做严格校验：覆盖不存在的 Token 或重复覆盖同一 Token 都会立刻报错，防止重构后出现静默失效的 Mock。
- 需要断言某个模块的私有 Provider 时，使用 `app.module(FeatureModule).get(PrivateToken)` 获取该模块可见范围内的实例。

```ts
import { describe, expect, test } from "bun:test";
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";

interface PaymentGateway {
  charge(amountCents: number): Promise<{ readonly receiptId: string }>;
}

const PAYMENT_GATEWAY = createToken<PaymentGateway>("PAYMENT_GATEWAY");

@Injectable(PAYMENT_GATEWAY)
class CheckoutService {
  constructor(private readonly gateway: PaymentGateway) {}

  async checkout(amountCents: number) {
    const res = await this.gateway.charge(amountCents);
    return { paid: true, receiptId: res.receiptId };
  }
}

const BillingModule = defineModule({
  name: "BillingModule",
  providers: [
    {
      provide: PAYMENT_GATEWAY,
      useValue: {
        async charge() {
          throw new Error("Real gateway must not be called in unit tests");
        },
      },
    },
    CheckoutService,
  ],
  exports: [CheckoutService],
});

describe("CheckoutService", () => {
  test("swaps external gateway via ApplicationOptions.overrides", async () => {
    const charges: number[] = [];

    // 支持标准 `await using` 自动释放，等价于 try/finally { await app.close(); }
    await using app = createApp(BillingModule, {
      overrides: [
        {
          provide: PAYMENT_GATEWAY,
          useValue: {
            async charge(amountCents: number) {
              charges.push(amountCents);
              return { receiptId: "rcpt_test_001" };
            },
          },
        },
      ],
    });

    await app.init();
    const service = app.get(CheckoutService);
    const result = await service.checkout(4990);

    expect(result).toEqual({ paid: true, receiptId: "rcpt_test_001" });
    expect(charges).toEqual([4990]);
  });
});
```

## 3. 零端口 HTTP API 集成测试

`HttpApp` 提供 `app.inject()`（底层委托给 `HttpServer.prototype.fetch()`），**无需绑定任何 TCP 端口**，首次调用时自动懒编译路由表，并让请求完整经过全局前缀、中间件链、Standard Schema 校验、`CookieJar`、`ctx.ip` 解析与 `ErrorFilter`：

```ts
import { describe, expect, test } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post, type Input } from "@sunxjs/http";
import { z } from "zod";

const createOrderSchema = {
  body: z.object({ sku: z.string().min(1), qty: z.number().int().positive() }),
} as const;

@Injectable()
@Controller("/orders")
class OrdersController {
  @Post("/", createOrderSchema)
  create(input: Input<typeof createOrderSchema>) {
    return { id: "ord_1", sku: input.body.sku, qty: input.body.qty };
  }

  @Get("/whoami")
  whoami(input: Input) {
    return { ip: input.ip ?? "unknown", tag: input.query.get("tag") };
  }
}

describe("Orders API", () => {
  test("validates body, routes prefix, and resolves trusted proxy IP without opening a port", async () => {
    const orders = defineModule({ name: "Orders", providers: [OrdersController] });
    const root = defineModule({
      name: "Root",
      imports: [
        orders,
        HttpModule.forRoot({
          prefix: "/api/v1",
          server: { trustedProxies: 1 },
        }),
      ],
    });

    await using app = await HttpFactory.create(root);

    // 1. 合法 POST 请求（`json` 选项自动序列化并设置 content-type）
    const created = await app.inject({
      method: "POST",
      path: "/api/v1/orders",
      json: { sku: "SUNX-PRO", qty: 2 },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: "ord_1", sku: "SUNX-PRO", qty: 2 });

    // 2. 非法载荷触发 Standard Schema 400 校验错误
    const invalid = await app.inject({
      method: "POST",
      path: "/api/v1/orders",
      json: { sku: "", qty: -1 },
    });
    expect(invalid.status).toBe(400);

    // 3. 模拟 query、转发头与对端 remoteAddress
    const whoami = await app.inject({
      method: "GET",
      path: "/api/v1/orders/whoami",
      query: { tag: "canary" },
      headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
      remoteAddress: "10.0.0.1",
    });
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toEqual({ ip: "203.0.113.9", tag: "canary" });
  });
});
```

:::tip `app.inject()` 与 `server.fetch()` 的区别

两者执行完全一致的内存路由分发：`app.inject(input)` 是 `app.server.fetch(input)` 的便捷别名，均支持传入路径字符串（如 `app.inject("/health")`）、标准 `Request` 对象或 `InjectRequestOptions`（`method`、`path`/`url`、`query`、`headers`、`json`/`body`、`remoteAddress`、`signal`）。如果需要在测试中验证真实 TCP/WebSocket 握手，再调用 `const server = await app.listen(0)` 使用系统随机空闲端口。

:::

## 4. 结构化日志断言

`@sunxjs/logger/testing` 导出的 `createTestLogger()` 会创建一个默认 `level: "debug"`、扁平 `jsonFormat()` 且挂载 `MemoryTransport` 的日志组合，让你在零磁盘/控制台 I/O 下精确断言 `event`、`package`、`traceId`、`error` 以及脱敏效果：

```ts
import { expect, test } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";
import { httpLogging } from "@sunxjs/logger/http";
import { createTestLogger } from "@sunxjs/logger/testing";

@Injectable()
@Controller("/ping")
class PingController {
  @Get("/")
  ping() {
    return { ok: true };
  }
}

test("captures structured HTTP logs and verifies trace correlation", async () => {
  const { logger, memory } = createTestLogger({
    base: { service: "ping-api" },
    mask: { fields: ["secretToken"] },
  });

  const root = defineModule({
    imports: [
      defineModule({ providers: [PingController] }),
      HttpModule.forRoot({ middleware: [httpLogging(logger)] }),
    ],
  });

  await using app = await HttpFactory.create(root, { logger });
  const res = await app.inject({
    path: "/ping",
    headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
  });
  expect(res.status).toBe(200);

  // 按稳定 event 字段或级别检索捕获的日志
  const completed = memory.findByEvent("http.request.completed");
  expect(completed).toHaveLength(1);
  expect(completed[0]!.entry.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  expect(completed[0]!.entry.context.status).toBe(200);
  expect(memory.findByLevel("error")).toHaveLength(0);

  // 验证敏感字段脱敏
  logger.info("auth check", { event: "auth.checked", secretToken: "sk_live_123" });
  const authLog = memory.findByEvent("auth.checked")[0]!;
  expect(authLog.entry.context.secretToken).toBe("[REDACTED]");

  memory.clear();
});
```

`MemoryTransport` 还暴露只读属性 `records`（`{ entry, formatted }`）、`entries`、`lines`、`size` 以及 `maxEntries` 环形容量限制，适合单测断言和调试期内存日志缓冲。

## 5. 全栈内置内存替身参考

Sunx 每个基础设施包都内置了零外部依赖、支持**可注入虚拟时钟**或**确定性检查 API** 的内存实现，在测试环境中无需启动 Redis、S3、SMTP 或 RabbitMQ 即可覆盖绝大多数业务链路：

| 包 | 内存替身 | 关键测试能力与检查方法 |
|---|---|---|
| `@sunxjs/cache` | `MemoryStore` | 支持自定义单调时钟 `clock`（0ms 验证 TTL 过期）、`maxEntries` 淘汰测试、暴露 `size` / `evictions` / `expirations` |
| `@sunxjs/storage` | `MemoryStorageDriver` | 零磁盘 I/O，支持 `maxBytes`/`maxObjects` 容量限制测试、可选 `presign` 回调，暴露 `size` / `objectCount` / `usedBytes` |
| `@sunxjs/queue` | `MemoryQueueDriver` | 支持注入虚拟 `clock` 实现 0ms 确定性延迟与重试推进，完整支持优先级、去重、DLQ、`getJob`、`getStats` |
| `@sunxjs/email` | `MemoryEmailTransport` | 不可变发件箱快照：`outbox`、`size`、`last()`、`findByRecipient(addr)`、`clear()`，关闭后保留 `outbox` 便于关停断言 |
| `@sunxjs/idempotency` | `MemoryIdempotencyStore` & `createFakeRedisClient()`（`/testing`） | `MemoryIdempotencyStore` 支持虚拟 `clock` 与 `size`；`createFakeRedisClient()` 仿真 Bun/ioredis 客户端、PX TTL、全部 4 个幂等 Lua 脚本及 `failNext(err)` 故障注入 |
| `@sunxjs/resilience` | `MemoryRateLimitStore` | 支持注入 `clock` 验证滑动窗口与令牌桶恢复，提供 `size`、`reset(key)`、`clear()` |
| `@sunxjs/logger` | `MemoryTransport` & `createTestLogger()`（`/testing`） | 零 I/O 捕获 `entry` 与格式化文本行，提供 `findByEvent()`、`findByLevel()`、`clear()` |

## 6. 自定义驱动与传输器的 `/testing` 契约套件

如果你为项目或社区编写自定义存储驱动（如 OSS / GCS）、缓存后端（如 Redis / Memcached）、队列驱动、邮件传输器或限流存储，可以直接运行各包 `/testing` 子路径导出的官方契约套件，一次性验证所有边界条件与错误语义。

### 契约套件总表

| 导入路径 | 导出函数 | 运行方式 | 验证的核心契约 |
|---|---|---|---|
| `@sunxjs/logger/testing` | `verifyLogTransportContract(name, createFixture)` | 自动注册 `bun:test` `describe/it` | 多级别写入、`flush()` 送达、`error` 序列化、幂等 `close()` |
| `@sunxjs/cache/testing` | `verifyCacheStoreContract(store, opts?)` | 框架无关 `async` 函数（在 `test()` 中 `await`） | 缺失语义、读写删、TTL 过期、`delByPattern`、可选 `keys()` 与 `close()` |
| `@sunxjs/cache/testing` | `verifyCacheNotifierContract(notifier, opts?)` | 框架无关 `async` 函数 | 订阅、发布、取消订阅、可选 `onReconnect` 与 `close()` |
| `@sunxjs/storage/testing` | `verifyStorageDriverContract(driver, opts?)` | 框架无关 `async` 函数 | 缺失语义、文本/二进制/JSON/流/0 字节写入、Range 读取、原生 `copy`、前缀/分隔符/游标分页 `list`、`deleteMany`、可选 `presign` 与 `close()` |
| `@sunxjs/queue/testing` | `verifyQueueDriverContract(driver, opts?)` | 框架无关 `async` 函数 | 入队/消费/ack、失败重试/nack、按 `capabilities` 诚实验证延迟/优先级/去重/查询移除/死信重放与清空/统计、支持 `advanceClock` |
| `@sunxjs/email/testing` | `verifyEmailTransportContract(transport, opts?)` | 框架无关 `async` 函数 | 单封发送（text/html/headers/tags/idempotencyKey）、多收件人（to/cc/bcc/replyTo）、文本与内联 `cid` 附件、可选 `sendBatch`、`verify` 与幂等 `close()` |
| `@sunxjs/idempotency/testing` | `verifyIdempotencyStoreContract({ name, createStore, verifyClose? })` | 自动注册 `bun:test` `describe/it` | 原子 `acquire`、`lockToken` 栅栏保护（`extend`/`release`/`complete`）、虚拟时钟 TTL 过期、显式 `delete`、关闭后拒写 `IdempotencyClosedError` |
| `@sunxjs/resilience/testing` | `verifyRateLimitStoreContract(name, factory)` | 自动注册 `bun:test` `describe/it` | 滑动窗口与令牌桶双算法、Key 隔离、权重 `cost > 1`、虚拟时钟恢复、`reset()` 与幂等 `close()` |
| `@sunxjs/openapi/testing` | `verifyDocsRendererContract(renderer, opts?)` | 框架无关 `async` 函数 | `page()` 返回完整 HTML、已知静态资源返回 200 `Response`、未知资源返回 404 `Response`（附 `DOCS_CONTRACT_DOCUMENT`） |

### 运行示例

**模式 A：框架无关 `async` 契约函数**（适用于 `cache` / `storage` / `queue` / `email` / `openapi`）：

```ts
import { test } from "bun:test";
import { verifyStorageDriverContract } from "@sunxjs/storage/testing";
import { verifyCacheStoreContract } from "@sunxjs/cache/testing";
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";
import { verifyEmailTransportContract } from "@sunxjs/email/testing";
import { verifyDocsRendererContract } from "@sunxjs/openapi/testing";
import { MyOssStorageDriver } from "./oss-driver.ts";
import { MyRedisCacheStore } from "./redis-cache-store.ts";

test("MyOssStorageDriver conforms to StorageDriver contract", async () => {
  const driver = new MyOssStorageDriver({ bucket: "ci-test" });
  await verifyStorageDriverContract(driver, { presign: true, close: true });
});

test("MyRedisCacheStore conforms to CacheStore contract", async () => {
  const store = new MyRedisCacheStore({ url: "redis://127.0.0.1:6379" });
  // 网络后端建议适当调大 ttlMs 以消除网络抖动
  await verifyCacheStoreContract(store, { ttlMs: 120, close: true });
});
```

**模式 B：内建 `bun:test` 套件注册函数**（适用于 `logger` / `idempotency` / `resilience`）：

```ts
import { verifyLogTransportContract } from "@sunxjs/logger/testing";
import { verifyIdempotencyStoreContract } from "@sunxjs/idempotency/testing";
import { verifyRateLimitStoreContract } from "@sunxjs/resilience/testing";
import { MyCustomIdempotencyStore } from "./my-idempotency-store.ts";
import { MyCustomRateLimitStore } from "./my-rate-limit-store.ts";

// 直接在测试文件顶层调用，自动展开多条测试用例
verifyIdempotencyStoreContract({
  name: "MyCustomIdempotencyStore",
  createStore: (clock) => new MyCustomIdempotencyStore({ clock }),
});

verifyRateLimitStoreContract("MyCustomRateLimitStore", (clock) => {
  const store = new MyCustomRateLimitStore({ clock });
  return {
    store,
    advance: () => {
      // 套件已自动推进传入的 clock.now()，此处仅需同步外部状态（如有）
    },
  };
});

verifyLogTransportContract("MyCustomTransport", async () => {
  const lines: string[] = [];
  return {
    transport: {
      name: "custom",
      write(formatted) { lines.push(formatted); },
    },
    readLines: () => lines,
  };
});
```

## 7. Bun 覆盖率与 `@sunxjs/transform/preload` 注意事项

如果你同时启用了 `@sunxjs/transform/preload` 与 `bun test --coverage`，需要注意一个容易导致**函数覆盖率莫名偏低**的细节：

:::warning 为什么覆盖率脚本不要加载 `@sunxjs/transform/preload`？

`@sunxjs/transform` 在模块加载期会为每个源码文件中的**顶层具名类**追加一个惰性依赖元数据工厂函数（挂载在 `Symbol.for("sunx:deps")` 上），用于按需提供构造函数依赖描述符。

对于工具类、错误类、DTO 或从未被注册为 DI Class Provider 的类，这些由插件注入的元数据函数在运行期间永远不会被调用；而 Bun 的按文件函数覆盖率统计会把这些注入函数计为“未执行函数”，从而拉低真实业务代码的函数覆盖率。

:::

### 推荐的测试脚本拆分方案

参考 Sunx 仓库自身（如 `@sunxjs/http`）的实践，将**集成测试**与**覆盖率收集**拆为两条脚本：

```json
{
  "scripts": {
    "test": "bun test --preload @sunxjs/transform/preload ./test",
    "test:coverage": "bun test --coverage ./test"
  }
}
```

并在测试设计上遵循以下实践：

1. **核心业务逻辑与基础设施单元测试**：使用显式 `@Injectable(...)`、`static inject = [...]` 或 Factory Provider，这样在不加载 Transform preload 的 `test:coverage` 运行中也能全部通过，获得准确的行覆盖率与函数覆盖率（Sunx 自身要求各包行/函数覆盖率均达到 `≥ 90%`，报告输出至 `coverage/lcov.info`）。
2. **装饰器 / 零注解自动推断集成测试**：放在 `bun test --preload @sunxjs/transform/preload` 中验证真实的构造函数类型分析与 `Injected<typeof TOKEN>` 注入行为。
3. **避免在 `bunfig.toml` 全局强绑 `[test] preload`**：如果在 `bunfig.toml` 中写入了 `[test] preload = ["@sunxjs/transform/preload"]`，则运行 `bun test --coverage` 时也会自动带上 preload；建议改用 `package.json` 脚本按需传 `--preload`，或在 CI 中为覆盖率命令指定独立的 `--config`。
