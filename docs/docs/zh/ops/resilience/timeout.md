---
title: 超时控制
---

# 超时控制

`timeout` 为每次异步调用设置硬性耗时上限并自动联动 `AbortSignal`，防止失联请求永久挂起。

**生活类比：限时秒表**——给每一次外部调用设定绝对上限，到点就吹哨中止，防止一个失联 TCP 连接把请求永久挂死。

`timeout` 支持两种超时模式（`strategy`），并自动联动外层传入的 `AbortSignal`：

| 模式 | 行为说明 | 适用场景 |
|---|---|---|
| `"aggressive"`（默认） | 到期瞬间**立即**抛出 `ResilienceTimeoutError` 并中止内部 `signal`，同时安全吞掉孤立 Promise 的迟到 rejection，防止未处理异常崩溃进程。 | 出站 `fetch`、第三方 HTTP API、需要第一时间返回用户的请求 |
| `"cooperative"` | 到期中止 `signal`，但**等待回调完成清理**（如回滚数据库事务、关闭文件句柄）后再抛出 `ResilienceTimeoutError`。 | 需要确保事务回滚或资源安全释放的内部协作任务 |

:::tip 简写形式

不需要自定义名称或策略时，可直接传入毫秒数：`timeout(3_000)` 等价于 `timeout({ timeoutMs: 3_000 })`。

:::

## 运行示例：协作取消与 `signal` 透传

```ts
// timeout-demo.ts — 运行命令：bun run timeout-demo.ts
import { ResilienceTimeoutError, timeout } from "@sunxjs/resilience";

// 协作式超时：触发超时后等待内部清理逻辑完成后再抛错
const dbTxTimeout = timeout({
  name: "order-tx-timeout",
  timeoutMs: 80,
  strategy: "cooperative",
  onTimeout: ({ policy, timeoutMs, durationMs }) => {
    console.log(`[timeout] ${policy} exceeded ${timeoutMs}ms (actual=${durationMs}ms)`);
  },
});

let rolledBack = false;

try {
  await dbTxTimeout.execute(async ({ signal }) => {
    // 把 signal 透传给可取消的异步步骤（实际项目中直接传给 fetch(..., { signal }) 等）
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          // 收到中止信号后执行安全清理/事务回滚
          rolledBack = true;
          resolve();
        },
        { once: true },
      );
    });
  });
} catch (err) {
  if (err instanceof ResilienceTimeoutError) {
    console.log("Timed out cleanly:", { timeoutMs: err.timeoutMs, rolledBack });
    // { timeoutMs: 80, rolledBack: true }
  }
}
```

## 下一步

- [降级兜底](./fallback) —— 在 `ResilienceTimeoutError` 发生时返回缓存或默认值。
- [重试与重试预算](./retry) —— 在单次超时外层组合有限次数的退避重试。
- [事件与错误](./events-and-errors) —— 查阅 `ResilienceTimeoutError` 与超时事件载荷。
- [测试](./testing) —— 验证协作取消与超时清理路径。
