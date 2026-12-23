# 日志系统 (Logger)

日志是每个后端服务最基础的横切能力。`@sunxjs/core` 将 `Logger` 定义为**全框架唯一日志出口**并内置为全局可见的 `LOGGER` Token——任何模块、任何基础设施包都不直接调用裸 `console`，也不强制绑定某一个具体日志库。

- **零依赖开箱即用**：内置基于 `console` 的 `createLogger()`，支持级别过滤、结构化上下文字段与零堆分配的快速路径。
- **模块 / 包级上下文隔离**：通过 `logger.child(ctx)` 与 `packageLogger(logger, pkg)` 自动附着稳定的 `package` 与业务上下文。
- **旁路绝对安全**：日志记录属于旁路观测能力，任何自定义 Logger 或 `child()` 抛出的异常都必须被隔离，绝不影响业务主流程。
- **一键平滑升级生产日志**：在启动入口把 `createLogger()` 替换为 [`@sunxjs/logger`](/ops/logger) 的 `createStructuredLogger()`，全应用及全部 22 个 Sunx 包即刻获得扁平 JSON、敏感字段脱敏、文件轮转与 `AsyncLocalStorage` 全链路 `traceId` 关联，业务代码一行不改。

## `LOGGER` Token 与 `Logger` 接口

所有模块无需导入任何日志模块，都可以直接注入内建 Token `LOGGER`（在容器外也可以通过 `app.logger` 访问）：

```ts
export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type LogContext = Readonly<Record<string, unknown>>;

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, error?: unknown, context?: LogContext): void;
  child(context: LogContext): Logger;
}
```

注意 `error()` 的签名约定：**原始错误对象始终作为第 2 个参数传入**，以便底层日志器完整保留错误名、堆栈与 `cause` 链，切勿手动把 `error` 序列化塞进第 3 个 `context` 对象里：

```ts
import { Injectable, LOGGER, type Logger } from "@sunxjs/core";

@Injectable(LOGGER)
export class OrderService {
  private readonly log: Logger;

  constructor(logger: Logger) {
    // 派生带固定领域上下文的子 Logger
    this.log = logger.child({ module: "orders" });
  }

  async create(orderId: string, userId: string) {
    this.log.info("Order created", {
      event: "order.created",
      orderId,
      userId,
    });
  }

  async cancel(orderId: string) {
    try {
      await this.refund(orderId);
    } catch (error) {
      // 第二个参数传入原始 error，保留完整堆栈与 cause
      this.log.error("Failed to refund order", error, {
        event: "order.refund.failed",
        orderId,
      });
      throw error;
    }
  }

  private async refund(_orderId: string) {
    // ...
  }
}
```

## 内置 `createLogger()` 与日志级别

如果不传 `ApplicationOptions.logger`，`createApp()` 会自动使用默认级别为 `"info"` 的 `createLogger()`。你可以在应用启动时按环境设置级别或替换输出端：

```ts
import { createApp, createLogger } from "@sunxjs/core";
import { RootModule } from "./app.module.ts";

const logger = createLogger({
  // 级别权重：debug (10) < info (20) < warn (30) < error (40) < silent (100)
  level: process.env.NODE_ENV === "production" ? "info" : "debug",
});

const app = createApp(RootModule, { logger });
```

### 级别选型与测试静默

| 级别 | 权重 | 典型用途 |
|---|---|---|
| `"debug"` | `10` | 高频内部路径、Core 诊断事件自动桥接、本地排障 |
| `"info"` | `20` | 关键业务事实、服务启动/停止、常规状态变更（默认值） |
| `"warn"` | `30` | 可恢复降级（如缓存穿透回源、存储 fail-open 降级） |
| `"error"` | `40` | 需要告警或人工介入的失败、未捕获异常、生命周期钩子失败 |
| `"silent"` | `100` | 彻底关闭输出（推荐用于单元测试保持终端干净） |

单元测试中可以直接传入 `level: "silent"`，或者注入自定义 `console` 捕获断言：

```ts
const captured: unknown[][] = [];
const testLogger = createLogger({
  level: "debug",
  console: {
    debug: (...args) => captured.push(["debug", ...args]),
    info: (...args) => captured.push(["info", ...args]),
    warn: (...args) => captured.push(["warn", ...args]),
    error: (...args) => captured.push(["error", ...args]),
  },
});
```

## 子 Logger 与 `packageLogger()`

- **`logger.child(context)`**：返回一个携带固定上下文的新 `Logger`；后续调用日志方法时会自动合并父子上下文，**调用处传入的字段优先级更高**。
- **`packageLogger(logger, packageName)`**：专为框架集成包与公共库提供的安全包装辅助函数。它等价于 `logger.child({ package: packageName })`，但额外捕获自定义 Logger 实现 `child()` 时可能抛出的异常，异常时自动回退返回原 `logger` 实例，保证日志初始化永不阻断业务启动。

```ts
import { packageLogger, type Logger } from "@sunxjs/core";

export function createPaymentClient(logger: Logger) {
  const log = packageLogger(logger, "payments");
  return {
    charge(orderId: string) {
      log.info("Charge requested", { event: "payment.charge.requested", orderId });
    },
  };
}
```

:::info 结构化 `event` 字段约定

Sunx 跨包约定要求每条结构化日志都附带稳定的点分 `event` 字段（如 `"http.server.listening"`、`"queue.job.failed"`）。日志文案可以随时优化，但监控告警与日志检索应始终匹配稳定的 `event` 与 `package` 字段，详见 [错误、事件与日志契约](/reference/conventions)。

:::

## 与 Core 诊断的自动桥接

当 `logger.level === "debug"` 时，`@sunxjs/core` 会自动将容器状态迁移、模块编译、实例创建/销毁等诊断事实通过 `app.logger.debug()` 输出；当 `logger.level !== "silent"` 时，生命周期钩子失败会自动通过 `app.logger.error()` 记录，无需额外配置。

## 升级到生产级 `@sunxjs/logger`

`@sunxjs/core` 自带的 `createLogger()` 定位为轻量零开销默认实现，不负责 JSON 格式化、字段脱敏、磁盘轮转或分布式追踪。在生产环境中，只需引入 [`@sunxjs/logger`](/ops/logger) 并把 `StructuredLogger` 传给应用入口，即可无缝接管全部 `LOGGER` 注入点：

```ts
import { HttpFactory } from "@sunxjs/http";
import {
  ConsoleTransport,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
} from "@sunxjs/logger";
import { RootModule } from "./app.module.ts";

const logger = createStructuredLogger({
  level: "info",
  base: { service: "order-api" },
  transports: [
    new ConsoleTransport({ format: jsonFormat() }),
    new FileTransport({
      path: "./logs/app.log",
      rotate: { maxSize: "50mb", maxFiles: 10 },
    }),
  ],
});

// 全应用所有 @Injectable(LOGGER) 与全部 Sunx 包自动切换到生产结构化日志
const app = await HttpFactory.create(RootModule, { logger });
```

## 下一步

- 学习进程内类型化事件总线解耦：[事件总线 (EventBus)](/guide/core/event-bus)
- 探索生产级 JSON 格式化、脱敏、轮转与 `traceparent` 追踪：[结构化日志 (@sunxjs/logger)](/ops/logger)
