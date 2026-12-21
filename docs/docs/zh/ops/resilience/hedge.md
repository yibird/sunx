---
title: 对冲请求
---

# 对冲请求

`hedge` 通过延迟发起并发备份请求并取首个成功结果，显著降低幂等只读接口的 P99 长尾延迟。

**生活类比：赶飞机时同时叫两辆车，谁先到坐谁**——大部分时候第 1 辆车 3 分钟就到了；但如果某次正好遇上它堵车（长尾抖动），等 80ms 还没动静就立刻再派一辆备份车，哪辆先到就上哪辆，同时取消另一辆。

这正是 Google 经典论文 *The Tail at Scale* 提出的长尾延迟优化策略：

- 主请求发出后，若超过 `delayMs` 仍未返回（或提前遭遇满足 `shouldHedgeError` 的异常），立即并发拉起下一次备份尝试，最多额外发起 `maxHedges` 次（默认 `1`，总最大并发为 `1 + maxHedges`）。
- **首个成功即立刻返回结果，并同步 `abort` 其余所有较慢的在途请求**，把 P99 尾延迟直接砍半甚至降低一个数量级。

:::warning 严禁用于非幂等写操作！

`hedge` 在触发时会让多个相同请求同时抵达下游。**请严格只对安全、幂等的只读接口（如商品详情、搜索查询、只读数据库副本）使用 `hedge`**；绝不要用于扣款、库存扣减、创建订单或发送邮件！

:::

## 运行示例

```ts
// hedge-demo.ts — 运行命令：bun run hedge-demo.ts
import { hedge } from "@sunxjs/resilience";

const catalogHedge = hedge({
  name: "catalog-read-hedge",
  delayMs: 40,   // 主请求 40ms 还没回来就并发发起备份读
  maxHedges: 1,  // 总并发上限 = 1 + 1 = 2
  onHedge: ({ hedgeIndex, delayMs }) => {
    console.log(`[hedge] spawned backup #${hedgeIndex} after ${delayMs}ms`);
  },
});

let primaryAborted = false;

const item = await catalogHedge.execute(async ({ signal, attempt }) => {
  if (attempt === 1) {
    // 模拟主节点发生 GC 抖动（需要 300ms）
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 300);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          primaryAborted = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
    return { sku: "sku-1", from: "slow-primary" };
  }

  // 备份副本 10ms 极速响应，立即胜出并取消慢主请求！
  await Bun.sleep(10);
  return { sku: "sku-1", from: "fast-replica" };
});

console.log("Winner:", item, "primaryAborted:", primaryAborted);
// Winner: { sku: "sku-1", from: "fast-replica" } primaryAborted: true
```

## 下一步

- [重试与重试预算](./retry) —— 对比失败后串行重试与延迟触发的并发对冲。
- [超时控制](./timeout) —— 为对冲请求的整体耗时加上硬上限。
- [自定义扩展](./custom-extensions) —— 结合自定义策略记录胜出副本与取消指标。
- [事件与错误](./events-and-errors) —— 订阅对冲事件并观测尾延迟收益。
