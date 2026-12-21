---
title: 契约测试
---

# 契约测试

`@sunxjs/logger/testing` 专门提供两个零配置的测试工具，直接配合 `bun test` 使用：

| 扩展点 | 精确类型签名 | 所处管线阶段 | 典型用途 |
|---|---|---|---|
| `LogFilter` | `(entry: LogEntry) => LogEntry \| undefined` | Stage 4 | 采样高频 2xx 访问日志、丢弃噪音日志、动态打标 |
| `@sunxjs/logger/testing` | `createTestLogger()`、`verifyLogTransportContract()` | 单元/契约测试 | 断言结构化事件与脱敏，验证自定义 `LogTransport` 合规性 |

---

## 一、自定义 `LogFilter`（智能采样 10% 2xx 访问日志）

`LogFilter` 运行在 **Stage 4（脱敏、格式化与 I/O 之前）**，签名非常简洁：

```ts
export type LogFilter = (entry: LogEntry) => LogEntry | undefined;
```

- 返回原 `entry`（或浅拷贝修改后的新 `LogEntry`）：放行进入后续脱敏与输出。
- 返回 `undefined`：立刻丢弃，后续脱敏、JSON 序列化和写磁盘全部省掉。

### 完整示例：保留 100% 异常与慢请求，仅采样 10% 正常 2xx 访问日志

线上高 QPS 服务最耗日志存储的通常是海量 `200 OK` 访问日志。下面这个过滤器精准实现：

- 所有**非 HTTP 访问日志**（业务日志、队列日志等）：**100% 保留**；
- 所有 **4xx / 5xx** 或 **`warn` / `error`** 日志：**100% 保留**；
- 所有耗时达到阈值（如 `durationMs >= 500`）的**慢请求**：**100% 保留**；
- 其余快速 2xx / 3xx 的 `http.request.completed` 日志：仅按 **10%** 采样放行，并打上 `sampled: true` 标记方便下游按权重还原真实 QPS。

```ts
import type { LogEntry, LogFilter } from "@sunxjs/logger";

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

## 二、`createTestLogger()`：单元测试与集成测试断言

`createTestLogger(options?)` 默认以 `level: "debug"`、`format: jsonFormat()` 和内置 `MemoryTransport` 创建 `{ logger, memory }`，几行就能验证事件名、字段脱敏和自定义过滤/格式逻辑：

```ts
import { describe, expect, test } from "bun:test";
import { createTestLogger } from "@sunxjs/logger/testing";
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

---

## 三、`verifyLogTransportContract()`：一行验证自定义传输器契约

写完自定义 `LogTransport` 后，用官方契约套件 `verifyLogTransportContract(suiteName, createFixture)` 跑一遍，自动验证：

- 多级别（`debug` / `info` / `warn` / `error` + `Error` 对象）结构化写入与 `flush()` 完整送达；
- 幂等多次 `close()` 不抛错，且关闭后新日志被静默忽略。

下面直接用它验证自定义传输器 `BatchHttpLogTransport`（详见[自定义传输器与格式化](./custom-extensions)）：

```ts
import { verifyLogTransportContract } from "@sunxjs/logger/testing";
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

## 下一步

- [自定义传输器与格式化](./custom-extensions) —— 编写自定义 `LogTransport` 与 `LogFormat`。
- [错误体系](./errors) —— 查看 `LoggerError` 子类及错误隔离语义。
