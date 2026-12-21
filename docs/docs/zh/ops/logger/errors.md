---
title: 错误体系
---

# 错误体系

`@sunxjs/logger` 的所有错误类均继承自 `LoggerError` 并保留底层 `cause`：

| 错误类 | 附加属性 | 触发场景 |
|---|---|---|
| `LoggerConfigurationError` | `cause?` | 非法日志级别、空文件路径、非法 `highWaterMark` / `maxBufferBytes` / `flushIntervalMs` / `rotate.*` / `maxEntries`、非法 `collisionStrategy` / `collisionPrefix` / `mask` / `sanitize`，或 `LoggerModule.forRoot()` / `forRootAsync()` 配置错误 |
| `LoggerTransportError` | `cause?`, `transport?: string` | 传输器 I/O 写入、轮转、显式 `flush()` / `close()` 失败，或触发 `FileTransport` `maxBufferBytes` 反压丢弃 |
| `LoggerClosedError` | `cause?` | 对已关闭传输器执行受限显式操作 |

:::tip 什么时候会抛错，什么时候绝不抛错？

- **绝不抛错**：所有常规日志调用（`debug()` / `info()` / `warn()` / `error()`）严格执行旁路异常隔离，永远不会向业务代码抛出异常。
- **立即快速失败（Fail-Fast）**：构造期非法配置会立即抛出 `LoggerConfigurationError`，避免带病上线；显式 `await logger.flush()` / `await logger.close()` 遇到底层故障时会抛出 `LoggerTransportError` 或多端聚合的 `AggregateError`。

:::

---

## 下一步

- [自定义传输器与格式化](./custom-extensions) —— 在自定义传输器中正确抛出 `LoggerConfigurationError` 与 `LoggerTransportError`。
- [契约测试](./testing) —— 使用 `@sunxjs/logger/testing` 验证日志行为与传输器契约。
