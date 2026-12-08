---
title: 自定义扩展与契约测试
---

# 自定义扩展与契约测试

`@sunx/logger` 把整条日志管线的 5 个关键环节都设计成了极简、零耦合的函数或接口契约。无论你是想把日志批量推送到 Loki / Vector / ClickHouse，按比例采样高频 2xx 访问日志，还是输出 `logfmt` 格式、提取自定义业务对象摘要，都不需要魔改框架源码。

| 扩展点 | 精确类型签名 | 所处管线阶段 | 典型用途 |
|---|---|---|---|
| `LogTransport` | `{ name?, level?, format?, write(formatted, entry), flush?(), close?() }` | Stage 7 | 批量 HTTP 推送至 Loki / Vector / Datadog、写入 Kafka / ClickHouse |
| `LogFilter` | `(entry: LogEntry) => LogEntry \| undefined` | Stage 4 | 采样高频 2xx 访问日志、丢弃噪音日志、动态打标 |
| `LogFormat` | `(entry: LogEntry) => string` | Stage 6 | 输出 `logfmt`、Syslog、CloudEvents 等自定义文本格式 |
| `LogSerializer` | `(value: unknown) => unknown` | Stage 3 | 投影自定义领域对象（如 `Order`、`User`）或定制 `error` 字段 |
| `LogContextProvider` | `() => LogContext \| undefined` | Stage 2 | 桥接 OpenTelemetry Span、动态注入集群区域或灰度标记 |
| `@sunx/logger/testing` | `createTestLogger()`、`verifyLogTransportContract()` | 单元/契约测试 | 断言结构化事件与脱敏，验证自定义 `LogTransport` 合规性 |

---

## 一、自定义 `LogTransport`（批量推送至 Loki / Vector）

### 1. 接口契约与四条铁律

```ts
export interface LogTransport {
  readonly name?: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;
  write(formatted: string, entry: LogEntry): void | Promise<void>;
  flush?(): void | Promise<void>;
  close?(): void | Promise<void>;
}
```

编写生产级自定义传输器时，遵循四条核心约定：

1. **热路径不阻塞**：`write()` 应该尽快把日志放进内存缓冲区，达到批大小或定时间隔再异步发网，绝不阻塞每次业务日志调用。
2. **明确反压上限**：给内存队列设置 `maxBufferSize`，下游采集器宕机时丢弃超限日志并上报错误，避免把应用内存撑爆。
3. **`flush()` 保证已入队日志全部送达**：应用优雅停机（`onApplicationShutdown`）会调用 `logger.flush()`，必须等待在途请求与当前缓冲全部发完。
4. **`close()` 必须幂等且忽略关闭后写入**：重复调用 `close()` 不抛错，清理定时器（定时器建议调用 `.unref()`），并在关闭后静默忽略新 `write()`。

### 2. 完整可运行 Demo：`BatchHttpLogTransport`

下面的 `BatchHttpLogTransport` 将扁平 NDJSON 日志在内存中按批缓冲，并通过 HTTP `POST` 发送给 Vector / Loki / 自建日志网关，支持可注入 `fetch`（便于离线测试）、并发串行化刷盘与完整异常隔离：

```ts
import type { LogLevel } from "@sunx/core";
import {
  LoggerConfigurationError,
  LoggerTransportError,
  type LogEntry,
  type LogFormat,
  type LogTransport,
} from "@sunx/logger";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface BatchHttpLogTransportOptions {
  /** 目标采集端点（如 Vector HTTP Source 或自定义日志网关 URL）。 */
  readonly url: string;
  /** 可选自定义请求头（例如鉴权 Token）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 传输器名称，默认 `"batch-http"`。 */
  readonly name?: string;
  /** 可选单端最低级别。 */
  readonly level?: LogLevel;
  /** 可选单端格式化器。 */
  readonly format?: LogFormat;
  /** 单批最大条数，达到后立即触发后台上报，默认 `50`。 */
  readonly batchSize?: number;
  /** 定时刷出间隔（毫秒），默认 `2000`；设 `0` 关闭定时刷出。 */
  readonly flushIntervalMs?: number;
  /** 内存队列最大条数（反压上限），默认 `5000`。 */
  readonly maxBufferSize?: number;
  /** 注入自定义 `fetch`，便于单元测试离线模拟。 */
  readonly fetch?: FetchLike;
  /** 异步上报失败或反压丢弃时的回调。 */
  readonly onError?: (error: unknown) => void;
}

export class BatchHttpLogTransport implements LogTransport {
  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;

  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #batchSize: number;
  readonly #maxBufferSize: number;
  readonly #fetch: FetchLike;
  readonly #onError: ((error: unknown) => void) | undefined;

  #buffer: string[] = [];
  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<void> | undefined;
  #closed = false;
  #droppedCount = 0;

  constructor(options: BatchHttpLogTransportOptions) {
    if (!options.url || options.url.trim().length === 0) {
      throw new LoggerConfigurationError("BatchHttpLogTransport requires a non-empty url.");
    }
    this.name = options.name ?? "batch-http";
    this.level = options.level;
    this.format = options.format;
    this.#url = options.url;
    this.#headers = {
      "content-type": "application/x-ndjson",
      ...options.headers,
    };
    this.#batchSize = options.batchSize ?? 50;
    this.#maxBufferSize = options.maxBufferSize ?? 5000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#onError = options.onError;

    const flushIntervalMs = options.flushIntervalMs ?? 2000;
    if (flushIntervalMs > 0) {
      this.#timer = setInterval(() => {
        if (this.#buffer.length > 0 && !this.#closed) {
          void this.flush().catch((err) => this.#onError?.(err));
        }
      }, flushIntervalMs);
      // 不阻塞进程正常退出
      this.#timer.unref?.();
    }
  }

  get droppedCount(): number {
    return this.#droppedCount;
  }

  write(formatted: string, _entry: LogEntry): void {
    if (this.#closed) return;

    if (this.#buffer.length >= this.#maxBufferSize) {
      this.#droppedCount++;
      this.#onError?.(
        new LoggerTransportError(
          `BatchHttpLogTransport buffer limit (${this.#maxBufferSize}) exceeded; dropping log.`,
          { transport: this.name },
        ),
      );
      return;
    }

    this.#buffer.push(formatted);
    if (this.#buffer.length >= this.#batchSize) {
      void this.flush().catch((err) => this.#onError?.(err));
    }
  }

  async flush(): Promise<void> {
    if (this.#inFlight) {
      await this.#inFlight;
      if (this.#buffer.length === 0) return;
    }
    if (this.#buffer.length === 0) return;

    const run = this.#drain();
    this.#inFlight = run.finally(() => {
      this.#inFlight = undefined;
    });
    await this.#inFlight;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      if (this.#inFlight) await this.#inFlight.catch(() => {});
      return;
    }
    this.#closed = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    await this.flush();
  }

  async #drain(): Promise<void> {
    while (this.#buffer.length > 0) {
      const batch = this.#buffer.splice(0, this.#batchSize);
      const body = `${batch.join("\n")}\n`;
      try {
        const res = await this.#fetch(this.#url, {
          method: "POST",
          headers: this.#headers,
          body,
        });
        if (!res.ok) {
          throw new LoggerTransportError(
            `Log collector returned HTTP ${res.status}.`,
            { transport: this.name },
          );
        }
      } catch (cause) {
        if (cause instanceof LoggerTransportError) throw cause;
        throw new LoggerTransportError("Failed to push log batch over HTTP.", {
          transport: this.name,
          cause,
        });
      }
    }
  }
}
```

:::info 错误隔离说明

在 `StructuredLogger` 内部，如果自定义传输器的 `write()` 同步抛出异常或返回 rejected `Promise`，Logger 会自动捕获并转交给 `options.onError(error, "transport.<name>.write")`，**不会**影响其他传输器或业务主流程。而显式调用 `await logger.flush()` / `await logger.close()` 时，失败的传输器错误会被包装为 `LoggerTransportError`（多个端失败时聚合成 `AggregateError`）抛出，方便停机流程感知。

:::

---

## 二、自定义 `LogFilter`（智能采样 10% 2xx 访问日志）

`LogFilter` 运行在 **Stage 4（脱敏、格式化与 I/O 之前）**，签名非常简洁：

```ts
export type LogFilter = (entry: LogEntry) => LogEntry | undefined;
```

- 返回原 `entry`（或浅拷贝修改后的新 `LogEntry`）：放行进入后续脱敏与输出。
- 返回 `undefined`：立刻丢弃，后续脱敏、JSON 序列化和写磁盘全部省掉。

### 完整可运行 Demo：保留 100% 异常与慢请求，仅采样 10% 正常 2xx 访问日志

线上高 QPS 服务最耗日志存储的通常是海量 `200 OK` 访问日志。下面这个过滤器精准实现：

- 所有**非 HTTP 访问日志**（业务日志、队列日志等）：**100% 保留**；
- 所有 **4xx / 5xx** 或 **`warn` / `error`** 日志：**100% 保留**；
- 所有耗时达到阈值（如 `durationMs >= 500`）的**慢请求**：**100% 保留**；
- 其余快速 2xx / 3xx 的 `http.request.completed` 日志：仅按 **10%** 采样放行，并打上 `sampled: true` 标记方便下游按权重还原真实 QPS。

```ts
import type { LogEntry, LogFilter } from "@sunx/logger";

export interface AccessSamplerOptions {
  /** 快速 2xx/3xx 访问日志的采样率（0–1），默认 `0.1`（10%）。 */
  readonly sampleRate?: number;
  /** 慢请求阈值（毫秒），超过该耗时的请求 100% 保留，默认 `500`。 */
  readonly slowThresholdMs?: number;
  /** 可注入随机源，便于单测做确定性断言。 */
  readonly random?: () => number;
}

export function createHttpAccessSamplerFilter(
  options: AccessSamplerOptions = {},
): LogFilter {
  const sampleRate = options.sampleRate ?? 0.1;
  const slowThresholdMs = options.slowThresholdMs ?? 500;
  const random = options.random ?? Math.random;

  return (entry: LogEntry): LogEntry | undefined => {
    // 1. 仅对成功的 HTTP 完成访问日志做采样，业务日志全部保留
    if (entry.event !== "http.request.completed") {
      return entry;
    }

    const status = typeof entry.context.status === "number" ? entry.context.status : 200;
    const durationMs = typeof entry.context.durationMs === "number" ? entry.context.durationMs : 0;

    // 2. 4xx/5xx、告警/错误级别、慢请求全部 100% 保留
    if (status >= 400 || entry.level === "warn" || entry.level === "error" || durationMs >= slowThresholdMs) {
      return entry;
    }

    // 3. 快速正常请求按比例采样
    if (random() >= sampleRate) {
      return undefined;
    }

    // 不可变追加采样标记，不直接修改原 entry.context
    return {
      ...entry,
      context: {
        ...entry.context,
        sampled: true,
        sampleRate,
      },
    };
  };
}
```

挂载方式只需要一行 `filters: [createHttpAccessSamplerFilter({ sampleRate: 0.1, slowThresholdMs: 500 })]`。

---

## 三、自定义 `LogFormat`、`LogSerializer` 与 `contextProviders`

### 1. 自定义 `LogFormat`（复用 `buildFlatRecord` 保留冲突保护）

`LogFormat` 的签名是 `(entry: LogEntry) => string`（返回值**不含**末尾换行符，换行符由各 Transport 统一追加）。

强烈建议在自定义格式化器中调用官方导出的 `buildFlatRecord(entry, collisionStrategy, collisionPrefix)`——这样你不用重复造轮子，就能**自动继承全部 9 个保留字段的顺序与冲突保护**。

下面是一个直接可用的 **`logfmtFormat()`** 实现（Prometheus / Grafana / Fly.io 常用的 `key=value` 单行格式）：

```ts
import {
  buildFlatRecord,
  safeJsonStringify,
  type CollisionStrategy,
  type LogEntry,
  type LogFormat,
} from "@sunx/logger";

function formatLogfmtValue(value: unknown): string {
  if (typeof value === "string") {
    return /^[^\s="]+$/.test(value) && value.length > 0 ? value : safeJsonStringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  return safeJsonStringify(safeJsonStringify(value));
}

export function logfmtFormat(
  options: { readonly collisionStrategy?: CollisionStrategy; readonly collisionPrefix?: string } = {},
): LogFormat {
  const strategy = options.collisionStrategy ?? "prefix";
  const prefix = options.collisionPrefix ?? "ctx_";

  return (entry: LogEntry): string => {
    const flat = buildFlatRecord(entry, strategy, prefix);
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(flat)) {
      if (value === undefined) continue;
      pairs.push(`${key}=${formatLogfmtValue(value)}`);
    }
    return pairs.join(" ");
  };
}
```

### 2. 自定义 `LogSerializer`（领域对象瘦身投影）

`LogSerializer` 的签名是 `(value: unknown) => unknown`，在 **Stage 3（Filter 与脱敏之前）**运行，按上下文顶层键名匹配。

- 默认会对 `"error"` 键启用 `serializeError`（你也可以在 `serializers: { error: myErrorSerializer }` 中覆盖）。
- 业务上很适合给庞大的领域实体（比如带着 50 个商品明细的 `order` 或完整数据库行 `user`）配一个投影序列化器，只记录排障需要的核心字段，把敏感字段照常留给 Stage 5 脱敏：

```ts
import {
  createStructuredLogger,
  serializeRequest,
  serializeResponse,
  type LogSerializer,
} from "@sunx/logger";

interface OrderEntity {
  id: string;
  status: string;
  totalCents: number;
  items: readonly unknown[];
  customerPhone: string;
}

const serializeOrder: LogSerializer = (value) => {
  if (!value || typeof value !== "object") return value;
  const order = value as Partial<OrderEntity>;
  return {
    id: order.id,
    status: order.status,
    totalCents: order.totalCents,
    itemCount: Array.isArray(order.items) ? order.items.length : 0,
    // 仍可交给 Stage 5 脱敏器统一掩码
    phone: order.customerPhone,
  };
};

const logger = createStructuredLogger({
  serializers: {
    req: serializeRequest,
    res: serializeResponse,
    order: serializeOrder,
  },
});

const fullOrderEntity: OrderEntity = {
  id: "ord_2026",
  status: "paid",
  totalCents: 19900,
  items: [{ sku: "SKU-1", qty: 2 }],
  customerPhone: "13800138000",
};

logger.info("Order settled", { event: "order.settled", order: fullOrderEntity });
```

### 3. 自定义 `LogContextProvider`（动态上下文提供器）

`LogContextProvider` 的签名是 `() => LogContext | undefined`，每次真正通过 Level Gate 后在 Stage 2 自动调用，返回值与上下文合并时的优先级高于 `base` 和 `AsyncLocalStorage`；并且它返回的 `traceId` / `spanId` / `requestId` 具备**最高权威优先级**。

除了开箱即用的 `createOtelLogContextProvider(trace)`（来自 `@sunx/observability/otel`），你也可以编写自定义提供器，例如动态注入当前金丝雀发布通道或读取外部追踪上下文：

```ts
import { createStructuredLogger, type LogContextProvider } from "@sunx/logger";

let activeReleaseChannel = "stable";

const runtimeMetadataProvider: LogContextProvider = () => ({
  releaseChannel: activeReleaseChannel,
  region: Bun.env.DEPLOY_REGION ?? "local",
});

const logger = createStructuredLogger({
  contextProviders: [runtimeMetadataProvider],
});
```

---

## 四、官方测试工具（`@sunx/logger/testing`）

`@sunx/logger/testing` 专门提供两个零配置的测试工具，直接配合 `bun test` 使用：

### 1. `createTestLogger()`：单元测试与集成测试断言

`createTestLogger(options?)` 默认以 `level: "debug"`、`format: jsonFormat()` 和内置 `MemoryTransport` 创建 `{ logger, memory }`，几行就能验证事件名、字段脱敏和自定义过滤/格式逻辑：

```ts
import { describe, expect, test } from "bun:test";
import { createTestLogger } from "@sunx/logger/testing";
import { createHttpAccessSamplerFilter } from "./access-sampler";

describe("structured logging behavior", () => {
  test("redacts secrets and captures structured events", () => {
    const { logger, memory } = createTestLogger();

    logger.info("User signed in", {
      event: "auth.signIn",
      password: "super-secret-password",
      userId: "u_1",
    });

    const hits = memory.findByEvent("auth.signIn");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.entry.context.password).toBe("[REDACTED]");
    expect(hits[0]!.entry.context.userId).toBe("u_1");
  });

  test("samples fast 2xx access logs while keeping 5xx and slow requests", () => {
    const rolls = [0.05, 0.9]; // 0.05 < 0.1 保留，0.9 >= 0.1 丢弃
    let idx = 0;

    const { logger, memory } = createTestLogger({
      filters: [
        createHttpAccessSamplerFilter({
          sampleRate: 0.1,
          slowThresholdMs: 500,
          random: () => rolls[idx++] ?? 0.99,
        }),
      ],
    });

    // 快速 200 #1 -> 命中采样保留
    logger.info("GET /items 200", { event: "http.request.completed", status: 200, durationMs: 12 });
    // 快速 200 #2 -> 未命中采样丢弃
    logger.info("GET /items 200", { event: "http.request.completed", status: 200, durationMs: 15 });
    // 慢 200 -> 100% 保留
    logger.info("GET /report 200", { event: "http.request.completed", status: 200, durationMs: 820 });
    // 500 错误 -> 100% 保留
    logger.error("POST /pay 500", new Error("db down"), {
      event: "http.request.completed",
      status: 500,
      durationMs: 25,
    });

    expect(memory.size).toBe(3);
    expect(memory.entries[0]!.context.sampled).toBe(true);
    expect(memory.entries[1]!.context.durationMs).toBe(820);
    expect(memory.entries[2]!.context.status).toBe(500);
  });
});
```

### 2. `verifyLogTransportContract()`：一行验证自定义传输器契约

写完自定义 `LogTransport` 后，用官方契约套件 `verifyLogTransportContract(suiteName, createFixture)` 跑一遍，自动验证：

- 多级别（`debug` / `info` / `warn` / `error` + `Error` 对象）结构化写入与 `flush()` 完整送达；
- 幂等多次 `close()` 不抛错，且关闭后新日志被静默忽略。

下面直接用它验证上面实现的 `BatchHttpLogTransport`：

```ts
import { verifyLogTransportContract } from "@sunx/logger/testing";
import { BatchHttpLogTransport } from "./batch-http-transport";

verifyLogTransportContract("BatchHttpLogTransport", () => {
  const receivedLines: string[] = [];

  const transport = new BatchHttpLogTransport({
    url: "https://collector.internal/v1/logs",
    batchSize: 2,
    flushIntervalMs: 0, // 测试中关闭后台定时器，由 flush()/close() 确定性触发
    fetch: async (_input, init) => {
      const text = String(init?.body ?? "");
      for (const line of text.split("\n")) {
        if (line.trim().length > 0) receivedLines.push(line);
      }
      return new Response(null, { status: 202 });
    },
  });

  return {
    transport,
    readLines: () => receivedLines,
  };
});
```

---

## 五、错误码体系（`LOGGER_ERROR_CODES`）

`@sunx/logger` 拥有专属错误码段 `SXL1000`–`SXL1999`，所有错误类均继承自 `LoggerError`（暴露稳定只读 `code` 与底层 `cause`）：

| 常量键 | 错误码 | 错误类 | 附加属性 | 触发场景 |
|---|---|---|---|---|
| `LOGGER_ERROR_CODES.Configuration` | `SXL1000` | `LoggerConfigurationError` | `code`, `cause` | 非法日志级别、空文件路径、非法 `highWaterMark` / `maxBufferBytes` / `flushIntervalMs` / `rotate.*` / `maxEntries`、非法 `collisionStrategy` / `collisionPrefix` / `mask` / `sanitize`，或 `LoggerModule.forRoot()` / `forRootAsync()` 配置错误 |
| `LOGGER_ERROR_CODES.Transport` | `SXL1001` | `LoggerTransportError` | `code`, `cause`, `transport?: string` | 传输器 I/O 写入、轮转、显式 `flush()` / `close()` 失败，或触发 `FileTransport` `maxBufferBytes` 反压丢弃 |
| `LOGGER_ERROR_CODES.Closed` | `SXL1002` | `LoggerClosedError` | `code`, `cause` | 对已关闭传输器执行受限显式操作 |

:::tip 什么时候会抛错，什么时候绝不抛错？

- **绝不抛错**：所有常规日志调用（`debug()` / `info()` / `warn()` / `error()`）严格执行旁路异常隔离，永远不会向业务代码抛出异常。
- **立即快速失败（Fail-Fast）**：构造期非法配置（`SXL1000`）会在应用启动时立即抛出，避免带病上线；显式 `await logger.flush()` / `await logger.close()` 遇到底层故障时会抛出 `LoggerTransportError`（`SXL1001`）或多端聚合的 `AggregateError`。

:::
