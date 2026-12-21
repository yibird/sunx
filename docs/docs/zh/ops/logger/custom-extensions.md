---
title: 自定义传输器与格式化
---

# 自定义传输器与格式化

`@sunxjs/logger` 将日志输出端的传输与格式契约设计为极简、零耦合的 TypeScript 接口。无论你是想把日志批量推送到 Loki / Vector / ClickHouse，还是输出 `logfmt` 格式，都不需要修改框架源码。

| 扩展点 | 精确类型签名 | 所处管线阶段 | 典型用途 |
|---|---|---|---|
| `LogTransport` | `{ name?, level?, format?, write(formatted, entry), flush?(), close?() }` | Stage 7 | 批量 HTTP 推送至 Loki / Vector / Datadog、写入 Kafka / ClickHouse |
| `LogFormat` | `(entry: LogEntry) => string` | Stage 6 | 输出 `logfmt`、Syslog、CloudEvents 等自定义文本格式 |

---

## 一、自定义 `LogTransport`（批量推送至 Loki / Vector）

### 1. 接口契约与四条核心规则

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

### 2. 完整示例：`BatchHttpLogTransport`

下面的 `BatchHttpLogTransport` 将扁平 NDJSON 日志在内存中按批缓冲，并通过 HTTP `POST` 发送给 Vector / Loki / 自建日志网关，支持可注入 `fetch`（便于离线测试）、并发串行化刷盘与完整异常隔离：

```ts
import type { LogLevel } from "@sunxjs/core";
import {
  LoggerConfigurationError,
  LoggerTransportError,
  type LogEntry,
  type LogFormat,
  type LogTransport,
} from "@sunxjs/logger";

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

## 二、自定义 `LogFormat`（复用 `buildFlatRecord` 保留冲突保护）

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
} from "@sunxjs/logger";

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

---

## 下一步

- [自定义序列化器](./serializers) —— 为复杂领域对象编写投影序列化器。
- [错误体系](./errors) —— 了解 `LoggerConfigurationError`、`LoggerTransportError`、`LoggerClosedError` 与错误隔离边界。
- [契约测试](./testing) —— 使用 `verifyLogTransportContract()` 一行验证自定义 `LogTransport` 合规性。
