# 项目结构与分层规范

小项目怎么摆文件都能跑起来，但当后端增长到 20 个以上业务域、多个开发者并行提交时，**目录结构决定了架构边界能否长期守住**。

Sunx 推荐**按业务特性划分模块（Feature-First）**，而不是按技术角色平铺目录（Layer-First），并借助 `@sunxjs/core` 的编译期可见性规则，把团队口头约定变成无法绕过的编译期强约束。

## 按特性划分模块的依据

假设你把项目分成 `src/controllers/`、`src/services/`、`src/repositories/` 三个全局大目录：

- 修改“订单取消”一个功能，需要同时在 4~5 个相距甚远的目录之间跳转。
- 任何 Service 都能随手 `import` 另一个域的 Repository，依赖很快演变成网状耦合。
- 拆分微服务或删除下线业务时，根本分不清哪些文件属于这个域、哪些被别处偷偷引用。

改为 **Feature-First** 后，每个业务域自成一个高内聚目录，对外只暴露清晰的模块出口（`exports`）。再配合 Sunx 容器的模块隔离机制，即使有人试图跨模块注入私有 Repository，也会在 `app.init()` 阶段直接触发 `ProviderNotExportedError`。

## 推荐目录结构

下面是一个中大型生产服务的标准目录模板：

```text
my-sunx-service/
├── config/
│   ├── config.yaml                 # 公共默认配置（不含任何密钥）
│   ├── config.development.yaml     # 本地开发覆盖
│   └── config.production.yaml      # 生产环境覆盖（敏感值由环境变量注入）
├── src/
│   ├── config/
│   │   └── schema.ts               # 启动期 Zod / Standard Schema 配置校验
│   ├── infra/                      # 横切基础设施封装（数据库、缓存、队列、邮件等）
│   │   ├── database.module.ts      # 导出 DB_POOL 等类型化 Token
│   │   └── infra.module.ts         # 聚合共享基础设施模块并统一再导出
│   ├── features/                   # 按业务域划分的特性模块
│   │   ├── orders/
│   │   │   ├── schemas.ts          # 路由请求/响应 Schema 与 DTO 类型
│   │   │   ├── repository.ts       # 私有数据访问（不导出！）
│   │   │   ├── service.ts          # 领域服务（对外契约，显式导出）
│   │   │   ├── controller.ts       # HTTP 接入层（不导出！）
│   │   │   └── module.ts           # 模块边界组装
│   │   └── inventory/
│   │       ├── repository.ts
│   │       ├── service.ts
│   │       └── module.ts
│   ├── app.module.ts               # RootModule：拼装业务模块、基础设施与 HttpModule
│   ├── app.ts                      # createApplication() 工厂（供 main.ts 与测试共用）
│   └── main.ts                     # 进程入口：Logger、配置加载、优雅停机、监听端口
├── test/
│   ├── helpers/                    # 测试夹具与 Mock Provider 工厂
│   └── orders.e2e.test.ts          # app.inject() 端到端集成测试
├── bunfig.toml                     # 可选：@sunxjs/transform/preload 配置
└── package.json
```

## 严格的模块边界规则

要让 Sunx 的模块隔离发挥最大威力，团队应遵守以下四条边界规则：

| 组件类型 | 归属位置 | 是否放入 `exports` | 说明 |
|---|---|---|---|
| **Repository / DAO** | 特性模块私有 | **否** | 绝不跨模块直接访问别人的数据表或存储实现 |
| **Controller / WebSocket 端点** | 特性模块私有 | **否** | `@sunxjs/http` 通过内部模块注册表自动发现，无需对外导出 |
| **Domain Service / Port** | 特性模块公开契约 | **是** | 其他模块只能通过你导出的 Service 或类型化 Token 与你协作 |
| **Shared Infra Module** | `src/infra/` | **是** | 统一管理外部连接生命周期与 `forRootAsync` 装配，按需导出抽象客户端 |

依赖方向始终保持单向、无环：

```text
OrdersController ──▶ OrdersService ──▶ OrderRepository ──▶ DB_POOL (Infra)
                          │
                          ▼ (仅通过 InventoryModule.exports)
                   InventoryService ──▶ InventoryRepository ──▶ DB_POOL (Infra)
```

:::warning 避免“上帝模块”与循环导入

如果发现 `OrdersModule` 导入了 `BillingModule`，而 `BillingModule` 又需要导入 `OrdersModule`，说明两个域之间存在耦合过紧的共享逻辑或异步流程。常见解法有两种：
1. **抽取下沉模块**：把共享查询或基础领域模型提取到独立的底层模块。
2. **事件或队列解耦**：改用进程内 [`EVENT_BUS`](/guide/core/event-bus) 或持久化 [`@sunxjs/queue`](/infra/queue) 发布领域事件，将同步双向依赖转为单向异步通知。

:::

## 模块分层示例

### 特性模块：`OrdersModule`

`OrdersModule` 导入 `InfraModule` 与 `InventoryModule`，但只导出 `OrderService`：

```ts
// src/features/orders/module.ts
import { defineModule } from "@sunxjs/core";
import { InfraModule } from "../../infra/infra.module.ts";
import { InventoryModule } from "../inventory/module.ts";
import { OrdersController } from "./controller.ts";
import { OrderRepository } from "./repository.ts";
import { OrderService } from "./service.ts";

export const OrdersModule = defineModule({
  name: "OrdersModule",
  imports: [InfraModule, InventoryModule],
  providers: [OrderRepository, OrderService, OrdersController],
  exports: [OrderService],
});
```

### 根模块组装：`src/app.module.ts`

根模块只负责**拼装**，不承载具体业务逻辑。基础设施包统一使用 `forRootAsync` 从强类型 `AppConfig` 读取配置：

```ts
// src/app.module.ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { AppConfig } from "./config/schema.ts";
import { InfraModule } from "./infra/infra.module.ts";
import { InventoryModule } from "./features/inventory/module.ts";
import { OrdersModule } from "./features/orders/module.ts";

export const RootModule = defineModule({
  name: "RootModule",
  imports: [
    InfraModule,
    InventoryModule,
    OrdersModule,
    HttpModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        prefix: config.values.http.prefix,
        timeout: config.values.http.timeoutMs,
        server: {
          hostname: config.values.http.hostname,
          port: config.values.http.port,
          trustedProxies: config.values.http.trustedProxies,
        },
        shutdown: {
          drainDelay: config.values.http.drainDelayMs,
          timeout: config.values.http.shutdownTimeoutMs,
        },
      }),
    }),
  ],
});
```

## 生产入口与优雅停机模式

将应用构造拆成 `src/app.ts`（便于集成测试复用）与 `src/main.ts`（负责进程信号与外部 Logger 生命周期），是 Sunx 推荐的生产级入口模式。

```ts
// src/app.ts
import type { Config, ConfigLoadOptions, Logger, ProviderLike } from "@sunxjs/core";
import { HttpFactory, type HttpApp } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { health } from "@sunxjs/http-health";
import { helmet } from "@sunxjs/http-helmet";
import { httpLogging } from "@sunxjs/logger/http";
import { RootModule } from "./app.module.ts";
import { AppConfig } from "./config/schema.ts";

export interface BuildAppOptions {
  readonly logger: Logger;
  readonly config: ConfigLoadOptions<any, any> | Config<any>;
  readonly overrides?: readonly ProviderLike[];
  readonly closeTimeout?: number;
}

export async function buildApp(options: BuildAppOptions): Promise<HttpApp> {
  const app = await HttpFactory.create(RootModule, {
    logger: options.logger,
    config: options.config,
    overrides: options.overrides,
    closeTimeout: options.closeTimeout ?? 15_000,
  });

  const cfg = app.get(AppConfig);
  app.use(
    httpLogging(options.logger, {
      ignore: (ctx) => ctx.path === "/health" || ctx.path === "/ready",
    }),
    helmet(),
    cors({ origin: cfg.values.http.corsOrigin }),
    health({
      livenessPath: "/health",
      readinessPath: "/ready",
    }),
  );

  return app;
}
```

最后在 `src/main.ts` 中加载配置、创建 Logger、绑定停机钩子并开始监听：

```ts
// src/main.ts
import { loadConfig } from "@sunxjs/core";
import { createStructuredLogger, jsonFormat, prettyFormat } from "@sunxjs/logger";
import { buildApp } from "./app.ts";
import { AppConfig, appConfigSchema } from "./config/schema.ts";

const env = process.env.NODE_ENV ?? "development";
const isProd = env === "production";

// 1. 先加载并校验强类型配置，让 Logger 和应用共享同一份 AppConfig 实例
const { config } = await loadConfig({
  directory: "./config",
  environment: env,
  optional: true,
  env: { prefix: "APP_", coerce: true },
  schema: appConfigSchema,
  as: AppConfig,
});

// 2. 在应用启动前创建外部 Logger，确保 init/start 失败也能输出结构化错误
const logger = createStructuredLogger({
  level: config.values.log.level,
  base: { service: "orders-service", env },
  format: isProd ? jsonFormat() : prettyFormat(),
});

try {
  // 3. 传入预加载好的 AppConfig，避免重复读盘，所有模块可直接注入 AppConfig / Config
  const app = await buildApp({
    logger,
    config,
    closeTimeout: config.values.app.closeTimeoutMs,
  });

  // 4. 关键：把外部 Logger 的关闭放到 onAfterClose 中
  app.enableShutdownHooks({
    onAfterClose: () => logger.close(),
  });

  const server = await app.listen();
  logger.info("Service started", {
    event: "app.started",
    url: server.url?.toString(),
  });
} catch (error) {
  logger.error("Service failed to start", error, { event: "app.startFailed" });
  await logger.close();
  process.exit(1);
}
```

:::tip 为什么 `logger.close()` 要放在 `onAfterClose` 而不是某个 Provider 的 `onModuleDestroy`？

这是 Sunx 的**显式资源所有权**原则：

1. `logger` 是在 `HttpFactory.create()` 之前由调用方创建的外部资源。
2. 当 `app.close()` 执行到最后阶段时，Core 只会非破坏性地调用 `logger.flush?.()` 刷新缓冲，**绝不会擅自关闭外部 Logger**——否则停机末期的销毁错误、超时告警都无法落盘。
3. 将 `onAfterClose: () => logger.close()` 交给 `app.enableShutdownHooks(...)`，既保证了所有容器释放日志都能完整写出，又确保收到 `SIGINT` / `SIGTERM` 或手动调用 `await app.close()` 后，文件句柄和传输器都能恰好关闭一次。

:::

## 下一步

- 深入理解模块定义、Provider 种类与可见性编译规则：[模块边界与依赖注入](/guide/core/modules-and-di)
- 掌握多环境配置加载、环境变量覆盖与启动期校验：[配置管理](/guide/core/configuration)
