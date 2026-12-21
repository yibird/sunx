---
title: 传输器与日志轮转
---

# 传输器与日志轮转

`@sunxjs/logger` 内置 4 种开箱即用的传输器（`LogTransport`）。每个传输器都可以独立配置 `name`、`level` 与 `format`——也就是说，**同一个 Logger 实例可以一边往本地终端打彩色 `debug`，一边把全量 `info+` 扁平 JSON 写入轮转文件，再把 `error` 单独分流到告警文件**。

| 传输器 | 输出目标 | 默认 `name` | 是否异步刷盘 | 典型场景 |
|---|---|---|---|---|
| `ConsoleTransport` | `process.stdout` / `process.stderr`（或自定义流） | `"console"` | 否（直写流） | 容器 12-Factor 标准输出、本地彩色终端 |
| `FileTransport` | 本地磁盘文件（追加写 + 自动轮转 + 归档清理） | `"file"` | 是（微任务合并 + 串行刷盘） | 宿主机 / 持久化卷生产日志、独立错误日志文件 |
| `StreamTransport` | Web `WritableStream` 或 Node/Bun 可写流 | `"stream"` | 视底层流而定 | 自定义管道、Socket、gzip 压缩流、子进程采集 |
| `MemoryTransport` | 内存数组 / 有界环形缓冲 | `"memory"` | 否（零 I/O） | 单元测试断言、调试面板最近 N 条日志缓存 |

---

## 一、`ConsoleTransport`（标准输出与终端）

`ConsoleTransport` 遵循 12-Factor 容器日志惯例：默认将 `debug` / `info` / `warn` 写入 `process.stdout`，将 `error` 写入 `process.stderr`。它直接写入底层流，避免 `console.log()` 对字符串二次加引号或插入多余换行。

### 配置选项（`ConsoleTransportOptions`）

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `name` | `string` | `"console"` | 传输器名称（用于错误上报 `onError(err, "transport.<name>.write")`） |
| `level` | `LogLevel` | 继承 Logger | 覆盖单端最低输出级别 |
| `format` | `LogFormat` | 继承 Logger | 覆盖单端格式化器（如开发用 `prettyFormat()`、生产用 `jsonFormat()`） |
| `stdout` | `ConsoleWritable` | `process.stdout` | 自定义标准输出流（实现 `write(chunk: string)` 即可） |
| `stderr` | `ConsoleWritable` | `process.stderr` | 自定义标准错误流 |
| `stderrLevels` | `readonly ActiveLogLevel[]` | `["error"]` | 指定哪些级别路由到 `stderr`（例如改为 `["warn", "error"]`） |

### 示例：本地开发彩色排版，生产容器自动切扁平 NDJSON

```ts
import { ConsoleTransport, createStructuredLogger, jsonFormat, prettyFormat } from "@sunxjs/logger";

const isProd = Bun.env.NODE_ENV === "production";

const consoleTransport = new ConsoleTransport({
  name: "stdout",
  // 生产仅输出 info+；本地开发放开 debug 方便排查
  level: isProd ? "info" : "debug",
  // 生产切单行扁平 JSON 供 Fluent Bit / Loki 采集；本地彩色易读
  format: isProd ? jsonFormat() : prettyFormat({ colors: true, timestampFormat: "time" }),
  // 将 warn 与 error 统一导流至 stderr，便于容器告警分流
  stderrLevels: ["warn", "error"],
});

const logger = createStructuredLogger({
  level: isProd ? "info" : "debug",
  transports: [consoleTransport],
});
```

---

## 二、`FileTransport`（生产级轮转文件传输器）

`FileTransport` 专为高吞吐生产服务设计，内置四道生产级保护：

1. **热路径零阻塞**：`write()` 只把格式化后的文本压入内存队列，通过 `queueMicrotask` 自动合并同一事件循环 tick 内的多次写入；队列字节数达到 `highWaterMark`（默认 64 KiB）或到达 `flushIntervalMs`（默认 `1000`ms，定时器已 `.unref()` 不会阻塞进程退出）时，由**单串行排空循环**安全落盘。
2. **反压保护（`maxBufferBytes`）**：如果磁盘突然变慢或挂起，内存队列不会无限膨胀导致 OOM。一旦缓冲超过 `maxBufferBytes`（默认 16 MiB，必须 `>= highWaterMark`），新日志会被主动丢弃，同时递增只读属性 `transport.droppedCount` 并向 `onError` 上报 `LoggerTransportError`。
3. **追加写与 Windows 安全轮转**：以 `"a"` 模式打开活跃文件（重启进程不截断旧日志）；轮转前**先关闭活跃 `FileHandle` 再执行 `rename()`**，彻底规避 Windows 文件句柄锁定导致重命名失败的问题；首次按序号归档时自动扫描目录已有最大序号，避免重启后线性 `stat()` 探测。
4. **灵活轮转与自动清理**：支持按大小（`maxSize` 支持字节整数或 `"512kb"` / `"50mb"` / `"1gb"`，也单独导出了 `parseByteSize()`）、按自然日（`daily: true` + `timezone: "local" | "utc"`，内部缓存当日毫秒边界避免逐行格式化日期）以及 `maxFiles` 按最旧优先自动删除过期归档。

### 配置选项（`FileTransportOptions` & `FileRotateOptions`）

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `path` | `string` | **必填** | 活跃日志文件路径（如 `"./logs/app.log"`） |
| `name` | `string` | `"file"` | 传输器名称 |
| `level` | `LogLevel` | 继承 Logger | 单端最低级别（如错误日志单独配 `"error"`） |
| `format` | `LogFormat` | 继承 Logger | 单端格式化器（文件落盘强烈建议使用 `jsonFormat()`） |
| `highWaterMark` | `number` | `65536` (64 KiB) | 触发立即异步刷盘的缓冲字节阈值 |
| `maxBufferBytes` | `number` | `16777216` (16 MiB) | 内存队列硬上限（反压保护），必须 `>= highWaterMark` |
| `flushIntervalMs` | `number` | `1000` | 定时刷盘间隔（毫秒）；设 `0` 禁用定时器（仅靠 `highWaterMark` 与 `flush()`） |
| `mkdir` | `boolean` | `true` | 父目录不存在时是否自动递归创建 |
| `rotate` | `FileRotateOptions` | `undefined`（不轮转） | 轮转配置对象，见下表 |
| `onError` | `(error: unknown) => void` | `undefined` | 异步刷盘、轮转失败或反压丢弃时的回调 |

`FileRotateOptions` 子选项：

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxSize` | `number \| ByteSize` | `undefined` | 单文件大小上限，支持字节数或 `"512kb"` / `"50mb"` / `"1gb"` |
| `daily` | `boolean` | `false` | 是否按自然日跨天自动切分归档 |
| `timezone` | `"local" \| "utc"` | `"local"` | `daily: true` 时用于判断跨天边界与归档日期的时区 |
| `maxFiles` | `number` | `undefined`（不清理） | 最多保留的历史归档数量（不含当前活跃文件），超出按最旧优先删除 |

### 示例：多端分流（全量轮转文件 + 独立错误告警文件 + 控制台）

```ts
import {
  ConsoleTransport,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  parseByteSize,
} from "@sunxjs/logger";

// 多个传输器共享同一个 jsonFormat 实例引用，Stage 6 只会序列化一次并复用结果！
const sharedJson = jsonFormat();

// 1. 全量业务与访问日志：按 50MB + 每天 UTC 零点轮转，最多保留 14 份归档
const appFile = new FileTransport({
  name: "app-file",
  path: "./logs/app.log",
  format: sharedJson,
  highWaterMark: 64 * 1024,          // 满 64 KiB 立即触发后台刷盘
  maxBufferBytes: 16 * 1024 * 1024,  // 超过 16 MiB 触发反压丢弃，保护进程不 OOM
  flushIntervalMs: 1000,             // 最长延迟 1 秒落盘（定时器已 unref）
  mkdir: true,                       // 自动创建 ./logs 目录
  rotate: {
    maxSize: "50mb",                 // 也可传 parseByteSize("50mb") 得到的精确字节数
    daily: true,
    timezone: "utc",
    maxFiles: 14,
  },
  onError: (err) => console.error("[app-file] transport error:", err),
});

// 2. 独立错误日志：只收 error 级别，保留 30 天方便事后审计
const errorFile = new FileTransport({
  name: "error-file",
  level: "error",                    // 仅写入 error 级别，忽略 debug/info/warn
  path: "./logs/error.log",
  format: sharedJson,                // 复用上面的 sharedJson，零重复 JSON.stringify
  rotate: {
    maxSize: parseByteSize("20mb"),
    daily: true,
    timezone: "utc",
    maxFiles: 30,
  },
});

const logger = createStructuredLogger({
  level: "info",
  base: { service: "order-api" },
  transports: [
    new ConsoleTransport({ name: "stdout", format: sharedJson }),
    appFile,
    errorFile,
  ],
});

// 可通过只读属性监控磁盘反压导致的丢弃条数
console.log("Dropped count:", appFile.droppedCount);
```

---

## 三、`StreamTransport`（Web / Node 可写流）

`StreamTransport` 同时兼容 Web 标准 `WritableStream<string | Uint8Array>` 与 Node/Bun 可写流（实现 `write()` 即可，支持可选 `flush()` / `end()` / `close()`）。

### 配置选项（`StreamTransportOptions`）

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `stream` | `WritableStream<string \| Uint8Array> \| NodeWritableLike` | **必填** | 目标可写流（如 gzip 压缩流、Unix Socket、子进程 stdin） |
| `name` | `string` | `"stream"` | 传输器名称 |
| `level` | `LogLevel` | 继承 Logger | 单端最低级别 |
| `format` | `LogFormat` | 继承 Logger | 单端格式化器 |
| `encodeUtf8` | `boolean` | `false` | 设为 `true` 时使用 `TextEncoder` 编码为 UTF-8 `Uint8Array` 后再写入流 |
| `ownsStream` | `boolean` | `false` | 设为 `true` 时在 `close()` 中关闭底层流；默认 `false` 避免误关共享流（如 `process.stdout`） |

```ts
import { StreamTransport, jsonFormat } from "@sunxjs/logger";

const streamTransport = new StreamTransport({
  name: "gzip-pipe",
  stream: customWritableStream,
  format: jsonFormat(),
  encodeUtf8: true,  // 下游流期望二进制字节块时开启
  ownsStream: true,  // 该流由传输器独占，logger.close() 时一并关闭
});
```

---

## 四、`MemoryTransport`（内存缓冲与单测断言）

`MemoryTransport` 零 I/O 捕获原始结构化 `LogEntry` 与格式化后的字符串，既适合单元测试断言，也适合用 `maxEntries` 构建有界环形缓冲（例如管理后台 `/debug/recent-logs` 接口查看最近 500 条日志）。

### 配置选项与实例 API

| 成员 | 类型 / 签名 | 说明 |
|---|---|---|
| `new MemoryTransport({ maxEntries?, name?, level?, format? })` | 构造选项 | `maxEntries` 不设则无限保存；设为正整数时超出自动淘汰最旧条目 |
| `records` | `readonly CapturedLogRecord[]` | 捕获的完整记录数组，每项为 `{ entry: LogEntry, formatted: string }` |
| `entries` | `readonly LogEntry[]` | 所有结构化 `LogEntry` 数组 |
| `lines` | `readonly string[]` | 所有格式化后的单行字符串数组 |
| `size` | `number` | 当前缓存条目总数 |
| `findByEvent(event)` | `(event: string) => readonly CapturedLogRecord[]` | 按 `entry.event` 精确过滤 |
| `findByLevel(level)` | `(level: ActiveLogLevel) => readonly CapturedLogRecord[]` | 按日志级别过滤 |
| `clear()` | `() => void` | 清空内存缓冲 |

```ts
import { createStructuredLogger, MemoryTransport } from "@sunxjs/logger";

// 仅保留最近 500 条日志，防止内存无限增长
const ringBuffer = new MemoryTransport({ maxEntries: 500 });

const logger = createStructuredLogger({
  level: "info",
  transports: [ringBuffer],
});

logger.info("Order created", { event: "order.created", orderId: "ord_1" });

// 快速检索特定业务事件或错误日志
const created = ringBuffer.findByEvent("order.created");
const errors = ringBuffer.findByLevel("error");
console.log(created.length, errors.length, ringBuffer.size);
```

---

## 下一步

- [脱敏与清洗](./redaction) —— 配置 23 项内置敏感键、路径通配符、自定义 `censor` 与防爆清洗上限。
- [自定义序列化器](./serializers) —— 使用内置 `serializeError` / `serializeRequest` / `serializeResponse` 与领域对象投影。
- [全链路追踪与 ALS 上下文](./tracing-and-context) —— 用 `AsyncLocalStorage` 与一行透传器打通 HTTP / Queue / Schedule / Email。
- [自定义传输器与格式化](./custom-extensions) —— 编写自定义 `LogTransport` 与 `LogFormat`。
