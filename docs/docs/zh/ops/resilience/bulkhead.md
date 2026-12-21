---
title: 舱壁隔离
---

# 舱壁隔离

`bulkhead` 通过并发信号量与可选有界队列隔离每个下游依赖，防止单个慢接口拖垮全局连接池。

**生活类比：轮船水密隔舱**——一艘船被铁板分隔成多个独立舱室，就算某个舱室撞礁进水，其它舱室依然安全漂浮。

在后端服务里，如果没有并发隔离，一旦“生成 PDF 报表”接口变慢，几百个堆积请求会瞬间占满全部数据库连接与工作线程，连最简单的登录、下单接口也被一起拖垮。`bulkhead` 通过**并发信号量 + 可选有界 FIFO 队列**把每个慢依赖锁在自己的并发配额里：

- **`maxConcurrent`**：允许同时执行的最大并发数（必填正整数）。
- **`maxQueue`**：并发槽位占满时最多排队的等待数，默认 `0`（即满载立即抛出 `BulkheadRejectedError`）。
- **`queueTimeoutMs`**：可选排队等待超时；超时立即出队并抛出 `BulkheadRejectedError`（`reason: "queue-timeout"`）。
- **无抢占与防泄漏保障**：槽位释放时直接交接给队首等待者（避免高并发下后来的请求插队）；排队期间如果调用方 `AbortSignal` 中止会立刻从队列移除，绝不占坑；`dispose()` 会干净拒绝所有排队等待者（`reason: "disposed"`）。

## 运行示例

```ts
// bulkhead-demo.ts — 运行命令：bun run bulkhead-demo.ts
import { bulkhead, BulkheadRejectedError } from "@sunxjs/resilience";

const reportBulkhead = bulkhead({
  name: "report-export",
  maxConcurrent: 2,     // 最多同时跑 2 个报表任务
  maxQueue: 1,          // 额外最多允许 1 个请求排队
  queueTimeoutMs: 500,  // 排队超过 500ms 自动放弃
});

const slowJob = (id: number) =>
  reportBulkhead.execute(async () => {
    await Bun.sleep(100);
    return `done-${id}`;
  });

// 同时发起 4 个请求：2 个立即执行、1 个进队列、第 4 个立即被舱壁拒绝
const results = await Promise.allSettled([slowJob(1), slowJob(2), slowJob(3), slowJob(4)]);

console.log("Outcomes:", results.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as BulkheadRejectedError).reason)));
// ["done-1", "done-2", "done-3", "capacity"]

console.log("Live stats:", reportBulkhead.stats());
// { active: 0, queued: 0, maxConcurrent: 2, maxQueue: 1, availableSlots: 2, availableQueue: 1 }

reportBulkhead.dispose();
```

## 下一步

- [限流](./rate-limiter) —— 在时间维度控制单位窗口内的请求速率。
- [超时控制](./timeout) —— 为每个占用并发槽位的调用设置硬性耗时上限。
- [HTTP 入站防护与路由装饰器](./http-protection) —— 在路由层统一挂载并发隔离策略。
- [事件与错误](./events-and-errors) —— 查看 `BulkheadRejectedError` 的拒绝原因枚举与监控事件。
