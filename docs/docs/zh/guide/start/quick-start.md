# 快速开始

本教程将带你从零搭建一个结构清晰、具备生产雏形的迷你 **Orders API**，涵盖以下核心环节：

- 使用 `@sunxjs/core` 组织模块与依赖注入（Repository → Service → Controller）
- 使用 `@sunxjs/http` 与 Zod（Standard Schema v1）实现类型安全的请求校验与响应
- 使用 `@sunxjs/logger` 与 `@sunxjs/logger/http` 接入结构化日志和自动请求链路追踪
- 使用 `app.inject()` 编写**零端口绑定**的端到端集成测试

## 环境准备

Sunx 面向 Bun 运行时构建，请先确认本地环境满足以下要求：

- **Bun `1.5.0+`**（执行 `bun --version` 检查）
- **TypeScript 5+**（无需 `experimentalDecorators` 或 `emitDecoratorMetadata`）

:::info 关于装饰器配置

Sunx 全部装饰器均遵循 TC39 Stage 3 标准。如果你的 `tsconfig.json` 中曾开启过 `"experimentalDecorators": true` 或 `"emitDecoratorMetadata": true`，请将它们**移除或设为 `false`**。

:::

## 第一步：初始化项目并安装依赖

**方式一：使用 CLI 一键初始化（推荐）**

```bash
bunx @sunxjs/cli new sunx-orders-demo
cd sunx-orders-demo
bun run dev
```

详见 [CLI 脚手架](/guide/start/cli)（支持 `--transform`、`--template minimal` 与 `sunx generate`）。

**方式二：手动初始化**

创建一个新目录并安装核心包与 Zod：

```bash
mkdir sunx-orders-demo && cd sunx-orders-demo
bun init -y
bun add @sunxjs/core @sunxjs/http @sunxjs/logger zod
```

:::tip 是否需要 `@sunxjs/transform`？

本教程优先采用显式 `@Injectable(...)` 声明，**零构建配置即可直接运行**。如果你希望省去 `@Injectable(...)` 注解、直接从构造函数参数自动推断依赖，完成本教程后可以阅读 [编译期无侵入 DI（Transform）](/guide/core/transform)。

:::

## 第二步：编写订单领域模块

按照“数据访问（Repository）→ 业务逻辑（Service）→ HTTP 控制器（Controller）→ 模块封装（Module）”的顺序，创建 `src/orders.module.ts`。

### 1. 定义领域模型与仓储

仓储类没有构造依赖，但在未启用 Transform 时，**无参类也必须显式标注 `@Injectable()`**（告诉容器“我明确有 0 个依赖”）：

```ts
// src/orders.module.ts
import { defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import {
  Controller,
  defineRouteSchemas,
  Get,
  NotFoundError,
  Post,
  type Input,
} from "@sunxjs/http";
import { z } from "zod";

export interface Order {
  readonly id: string;
  readonly sku: string;
  readonly quantity: number;
  readonly status: "created";
  readonly createdAt: string;
}

// 无构造依赖也必须显式声明 @Injectable()，表示该 Provider 不依赖其他实例
@Injectable()
class OrderRepository {
  // 示例使用进程内 Map 代替数据库；生产环境替换为真实仓储实现
  private readonly store = new Map<string, Order>();

  save(order: Order): Order {
    this.store.set(order.id, order);
    return order;
  }

  findAll(): Order[] {
    return [...this.store.values()];
  }

  findById(id: string): Order | undefined {
    return this.store.get(id);
  }
}
```

### 2. 编写业务服务并注入内建 `LOGGER`

`@sunxjs/core` 会把内建的运行时 Token 常量自动暴露给所有模块，直接按构造参数顺序传入 `@Injectable(...)` 即可：

:::info 为什么 Token 是全大写 `LOGGER`，而参数类型是大驼峰 `Logger`？

在 `@sunxjs/core` 的源码契约中，**运行时 DI Token 常量统一采用全大写**，而对应的 **TypeScript 接口类型采用大驼峰**（因为接口在运行时会被擦除，不能作为值传给 `@Injectable(...)`）：

- 注入令牌（运行时值）：`LOGGER`、`EVENT_BUS`、`APPLICATION_LIFECYCLE`（配置类 `Config` / `AppConfig` 本身既是运行时类 Token 也是类型）
- 参数类型（编译期类型）：`Logger`、`EventBus`、`ApplicationLifecycle`（以及 `Config` / `AppConfig`）

:::

```ts
// 续 src/orders.module.ts
// 构造参数顺序与 @Injectable(...) 的 Token 顺序一一对应
@Injectable(OrderRepository, LOGGER)
export class OrderService {
  private readonly logger: Logger;

  constructor(
    private readonly repo: OrderRepository,
    logger: Logger,
  ) {
    // 派生子 Logger 并绑定固定字段，后续日志会自动带上 component=OrderService
    this.logger = logger.child({ component: "OrderService" });
  }

  create(sku: string, quantity: number): Order {
    const order: Order = {
      // UUIDv7 按时间有序，便于数据库索引与排序
      id: Bun.randomUUIDv7(),
      sku,
      quantity,
      status: "created",
      createdAt: new Date().toISOString(),
    };
    this.repo.save(order);
    // event 为稳定的事件名，便于日志检索与指标聚合
    this.logger.info("Order created", {
      event: "order.created",
      orderId: order.id,
      sku: order.sku,
      quantity: order.quantity,
    });
    return order;
  }

  list(): Order[] {
    return this.repo.findAll();
  }

  getById(id: string): Order {
    const order = this.repo.findById(id);
    if (!order) {
      throw new NotFoundError(`Order "${id}" not found`, {
        code: "ORDER_NOT_FOUND",
      });
    }
    return order;
  }
}
```

### 3. 编写控制器与 Zod 输入校验

`@sunxjs/http` 原生支持 **Standard Schema v1**（Zod、Valibot、ArkType 等均可直接传入，无需额外适配器）。使用 `defineRouteSchemas(...)` 保留 Schema 字面量类型后，处理器中的 `input.body` 与 `input.params` 会获得完整的静态类型推导：

```ts
// 续 src/orders.module.ts
const createOrderSchema = defineRouteSchemas({
  body: z.object({
    sku: z.string().min(1, "sku must not be empty"),
    quantity: z.number().int().positive("quantity must be a positive integer"),
  }),
});

const findOrderSchema = defineRouteSchemas({
  params: z.object({
    id: z.string().min(1),
  }),
});

// 控制器同样是普通 Provider；@Controller 只附加路由元数据
@Injectable(OrderService)
@Controller("/orders")
class OrdersController {
  constructor(private readonly orders: OrderService) {}

  // 返回普通对象时自动序列化为 application/json，状态码 200
  @Get("/")
  list() {
    return { items: this.orders.list() };
  }

  @Get("/:id", findOrderSchema)
  getOne(input: Input<typeof findOrderSchema, "/:id">) {
    // input.params.id 已推导为 string
    return this.orders.getById(input.params.id);
  }

  @Post("/", createOrderSchema)
  create(input: Input<typeof createOrderSchema>) {
    // POST 成功默认返回 201 Created；input.body 已经过 Zod 校验与类型推导
    return this.orders.create(input.body.sku, input.body.quantity);
  }
}
```

### 4. 封装模块并声明可见边界

把仓储、服务、控制器注册进 `OrdersModule`，但**只导出 `OrderService`**——这样外部模块不能绕过业务服务直接操作 `OrderRepository`：

```ts
// 续 src/orders.module.ts
export const OrdersModule = defineModule({
  name: "OrdersModule",
  // 三个类都注册为 Provider；Controller 无需导出
  providers: [OrderRepository, OrderService, OrdersController],
  // 仅导出服务，外部模块无法直接解析仓储
  exports: [OrderService],
});
```

## 第三步：组装根模块与 HTTP 应用

将“应用装配”独立为 `src/app.ts`，方便运行入口与集成测试共用同一份装配逻辑：

```ts
// src/app.ts
import { defineModule, type Logger } from "@sunxjs/core";
import { HttpFactory, HttpModule, type HttpApp } from "@sunxjs/http";
import { httpLogging } from "@sunxjs/logger/http";

import { OrdersModule } from "./orders.module.ts";

export const RootModule = defineModule({
  name: "RootModule",
  imports: [
    OrdersModule,
    // 自动发现应用依赖图中所有带 @Controller / @WebSocket 的类，并统一挂载前缀
    HttpModule.forRoot({
      // 所有已发现路由统一挂载 /api/v1 前缀
      prefix: "/api/v1",
    }),
  ],
});

export async function createOrdersApp(logger: Logger): Promise<HttpApp> {
  const app = await HttpFactory.create(RootModule, {
    logger,
    // 应用关闭的外层总时限：超时后强制结束剩余资源
    closeTimeout: 10_000,
  });

  // 挂载结构化访问日志与 W3C traceparent / x-request-id 自动关联中间件
  app.use(httpLogging(logger));

  return app;
}
```

## 第四步：编写启动入口并运行服务

在 `src/main.ts` 中创建生产级 `StructuredLogger`，安装优雅停机信号钩子并开始监听端口：

```ts
// src/main.ts
import { createStructuredLogger, jsonFormat, prettyFormat } from "@sunxjs/logger";
import { createOrdersApp } from "./app.ts";

const isProd = process.env.NODE_ENV === "production";

const logger = createStructuredLogger({
  level: isProd ? "info" : "debug",
  base: { service: "orders-api" },
  format: isProd ? jsonFormat() : prettyFormat(),
});

const app = await createOrdersApp(logger);

// 监听 SIGINT / SIGTERM；应用彻底关闭后再释放外部 Logger 的底层传输器
app.enableShutdownHooks({
  onAfterClose: () => logger.close(),
});

const port = Number(process.env.PORT ?? 3000);
const server = await app.listen(port);
logger.info("Orders API is listening", {
  event: "app.listening",
  url: server.url?.toString(),
});
```

启动服务：

```bash
bun run src/main.ts
```

打开另一个终端，用 `curl` 验证接口行为：

```bash
# 1. 创建订单（返回 201 Created，并附带 x-request-id 响应头）
curl -i -X POST http://localhost:3000/api/v1/orders \
  -H "content-type: application/json" \
  -d '{"sku":"BOOK-001","quantity":2}'

# 2. 触发 Zod 校验失败（自动返回 400 Bad Request + 结构化 issues）
curl -i -X POST http://localhost:3000/api/v1/orders \
  -H "content-type: application/json" \
  -d '{"sku":"","quantity":-3}'

# 3. 查询不存在的订单（返回 404 Not Found + 业务错误码 ORDER_NOT_FOUND）
curl -i http://localhost:3000/api/v1/orders/missing-id
```

观察服务端终端日志：你会发现 `OrderService` 打出的 `order.created` 日志与 `httpLogging` 打出的 `http.request.completed` 日志**自动共享同一个 `requestId` 和 `traceId`**——哪怕你从未把 `ctx` 传给 `OrderService`！这正是 `@sunxjs/logger/http` 通过 `AsyncLocalStorage` 实现的无侵入链路透传。

## 第五步：编写零端口集成测试（`app.inject()`）

在传统后端测试里，每个测试文件启动真实 TCP 监听端口既慢又容易发生端口冲突。`HttpApp` 内置的 `app.inject()` 会在内存中直接执行完整的中间件、路由匹配、Zod 校验、DI 解析与 `ErrorFilter` 管线，**完全不占用操作系统端口**。

创建 `src/orders.test.ts`：

```ts
// src/orders.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLogger } from "@sunxjs/core";
import type { HttpApp } from "@sunxjs/http";
import { createOrdersApp } from "./app.ts";

describe("Orders API", () => {
  let app: HttpApp;

  beforeAll(async () => {
    // 测试期间使用静默 Logger，保持输出干净
    app = await createOrdersApp(createLogger({ level: "silent" }));
  });

  afterAll(async () => {
    await app.close();
  });

  test("POST /api/v1/orders creates an order and GET retrieves it", async () => {
    // inject() 在内存中执行完整路由与中间件链，不监听 TCP 端口
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      json: { sku: "KEYB-87", quantity: 1 },
    });

    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("x-request-id")).toBeTruthy();

    const created = (await createRes.json()) as { id: string; sku: string; quantity: number };
    expect(created.sku).toBe("KEYB-87");
    expect(created.quantity).toBe(1);

    const getRes = await app.inject(`/api/v1/orders/${created.id}`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual(created);
  });

  test("rejects invalid body with 400 validation issues", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      json: { sku: "", quantity: 0 },
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { statusCode: number; details?: { issues: unknown[] } };
    expect(body.statusCode).toBe(400);
    expect(body.details?.issues.length).toBeGreaterThanOrEqual(2);
  });

  test("returns 404 for unknown order id", async () => {
    const res = await app.inject("/api/v1/orders/does-not-exist");
    expect(res.status).toBe(404);
  });
});
```

运行测试：

```bash
bun test
```

:::tip 用 `await using` 简化单测清理

`HttpApp` 和 Core `Application` 都实现了标准的 `[Symbol.asyncDispose]()`。在独立测试用例里，你甚至可以直接写 `await using app = await createOrdersApp(...)`，作用域结束时自动调用 `app.close()`。

:::

## 下一步

- 了解如何在真实多人协作项目中组织目录与模块边界：[项目结构与分层规范](/guide/start/project-structure)
- 掌握所有 Provider 类型、动态模块、可见性规则与 `overrides` 测试替身：[模块边界与依赖注入](/guide/core/modules-and-di)
- 想要去掉所有 `@Injectable(...)` 样板代码？查看 [编译期无侵入 DI（Transform）](/guide/core/transform)
- 探索完整的路由、中间件、SSE、WebSocket 与 OpenAPI 文档：[HTTP 架构总览](/web/overview)
