---
title: 契约测试
---

# 契约测试与确定性测试（`@sunxjs/queue/testing`）

`@sunxjs/queue` 通过两项测试基础设施，让你既能在 **0 毫秒**内确定性验证长延迟/指数退避业务逻辑，也能用官方契约套件一键验证任意自定义 `QueueDriver` 是否完全满足运行时语义。

## 1. 官方驱动契约验证套件：`verifyQueueDriverContract()`

只要自定义驱动通过了 `@sunxjs/queue/testing` 导出的 `verifyQueueDriverContract(driver, options?)`，即可确信它与 4 种内置驱动遵循一致的行为契约。

### 自动适配能力矩阵的 9 项验证

`verifyQueueDriverContract()` 会读取 `driver.capabilities` 并动态调整每项用例的断言方向：

1. **基础入队、消费与 `ack()`**：校验任务名、序列化负载、Headers 透传与 1-based `attempt`。
2. **失败重试与 `nack({ requeue: true })`**：验证重新投递后 `attempt` 严格递增至 `2`。
3. **延迟投递（自适应 `capabilities.delay`）**：
   - `true` 时验证延迟到期前不提前消费、到期后准时投递；
   - `false` 时做**反向诚实验证**，断言传入 `delay > 0` 必须抛出 `QueueCapabilityError`。
4. **优先级排序**（`capabilities.priority === true` 时）：验证数值更小的 `priority` 先被消费。
5. **去重**（`capabilities.deduplication === true` 时）：验证相同 `deduplicationKey` 第二次入队返回 `deduplicated: true`、保留原 `id` 且仅消费一次。
6. **任务查询与移除**（`capabilities.jobLookup === true` 时）：验证 `getJob()` 与幂等 `removeJob()`。
7. **死信队列全链路**（`capabilities.deadLetter === true` 时）：验证进入死信、`listDeadLetters()`、`replayDeadLetter()` 重新执行成功与 `purgeDeadLetters()` 清空。
8. **统计快照**（`capabilities.stats === true` 时）：验证 `getStats()` 字段完整性与非负计数。
9. **优雅关闭**（`options.close === true` 时）：验证 `driver.close()` 可顺利完成并释放资源。

### `QueueDriverContractOptions` 参数说明

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `queuePrefix` | `string` | 随机前缀 | 测试使用的物理队列名前缀，避免与真实数据冲突 |
| `timeout` | `number` | `2_000` | 单项断言等待消费的最大毫秒数 |
| `delay` | `number` | `40` | 延迟投递用例使用的延迟毫秒数 |
| `advanceClock` | `(ms: number) => void \| Promise<void>` | `undefined` | 虚拟时钟推进钩子，配合 `FakeQueueClock` 实现 0ms 确定性契约测试 |
| `close` | `boolean` | `false` | 是否在末尾调用并验证 `driver.close()` |

---

## 2. 可注入虚拟时钟（`QueueClock`）：0ms 测试延迟与退避

真实生产中，一条任务可能延迟 10 分钟或经历 `1s -> 2s -> 4s` 指数退避。通过实现 `QueueClock`（默认实现为 `SystemQueueClock` / `systemQueueClock`）并注入到驱动与 `createQueueManager()`，单测可以在 0 毫秒内确定性推进任意长度的逻辑时间，彻底告别 `Bun.sleep()`：

```ts
// fake-queue-clock.ts
import type { QueueClock, QueueTimerHandle } from "@sunxjs/queue";

const TIMER_ID = Symbol("fake-timer-id");

interface TimerEntry {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export class FakeQueueClock implements QueueClock {
  #now: number;
  #mono = 0;
  #nextId = 1;
  readonly #timers = new Map<number, TimerEntry>();

  constructor(initialNow = 1_700_000_000_000) {
    this.#now = initialNow;
  }

  now(): number {
    return this.#now;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, delay: number): QueueTimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, {
      id,
      dueAt: this.#now + Math.max(0, delay),
      callback,
      cancelled: false,
    });
    return { unref() {}, [TIMER_ID]: id } as unknown as QueueTimerHandle;
  }

  clearTimeout(handle: QueueTimerHandle): void {
    const id = (handle as Record<symbol, number | undefined>)[TIMER_ID];
    if (id === undefined) return;
    const entry = this.#timers.get(id);
    if (entry) {
      entry.cancelled = true;
      this.#timers.delete(id);
    }
  }

  /** 按到期时间顺序推进虚拟时钟，每步让出微任务队列。 */
  async advance(ms: number): Promise<void> {
    const target = this.#now + Math.max(0, ms);
    while (true) {
      let next: TimerEntry | undefined;
      for (const timer of this.#timers.values()) {
        if (timer.cancelled) continue;
        if (
          timer.dueAt <= target &&
          (!next || timer.dueAt < next.dueAt || (timer.dueAt === next.dueAt && timer.id < next.id))
        ) {
          next = timer;
        }
      }
      if (!next) break;
      const delta = Math.max(0, next.dueAt - this.#now);
      this.#now = next.dueAt;
      this.#mono += delta;
      this.#timers.delete(next.id);
      next.callback();
      await flushMicrotasks();
    }
    if (target > this.#now) {
      this.#mono += target - this.#now;
      this.#now = target;
    }
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}
```

### 在 0ms 内验证 60 秒延迟与指数重试

```ts
// retry-clock.test.ts — 运行命令：bun test retry-clock.test.ts
import { expect, test } from "bun:test";
import { createQueueManager, MemoryQueueDriver } from "@sunxjs/queue";
import { FakeQueueClock } from "./fake-queue-clock.ts";

test("60s delayed job with exponential retry runs deterministically in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });
  await using manager = createQueueManager({ driver, ownsDriver: true, clock });

  const attempts: number[] = [];
  manager.registerWorker(
    "billing",
    async (job) => {
      attempts.push(job.attempt);
      if (job.attempt === 1) throw new Error("transient failure");
    },
    {
      maxAttempts: 2,
      backoff: { type: "exponential", delay: 5_000 },
    },
  );

  await manager.start();
  await manager.queue("billing").enqueue("sync", { ok: true }, { delay: 60_000 });

  await clock.advance(59_999);
  expect(attempts).toEqual([]); // 尚未到期

  await clock.advance(1);
  expect(attempts).toEqual([1]); // 第 60_000ms 首次触发并失败

  await clock.advance(5_000);
  expect(attempts).toEqual([1, 2]); // 退避 5_000ms 后第二次重试成功
});
```

---

## 3. 使用 `bun test` 运行驱动契约验证

```ts
// sqlite-queue-driver.test.ts — 运行命令：bun test sqlite-queue-driver.test.ts
import { test } from "bun:test";
import { MemoryQueueDriver } from "@sunxjs/queue";
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";
import { FakeQueueClock } from "./fake-queue-clock.ts";
import { SqliteQueueDriver } from "./sqlite-queue-driver.ts";

test("SqliteQueueDriver satisfies official QueueDriver contract", async () => {
  const clock = new FakeQueueClock();
  const driver = new SqliteQueueDriver({
    filename: ":memory:",
    pollInterval: 10,
    clock,
  });

  await verifyQueueDriverContract(driver, {
    timeout: 2_000,
    delay: 50,
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("MemoryQueueDriver satisfies contract with FakeQueueClock in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });

  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});
```

:::tip 无外部中间件单测技巧

内置分布式驱动均预留了协议替身注入点，无需启动真实 Redis / RabbitMQ 即可测试适配层逻辑：
- `RedisQueueDriver`：通过 `options.client` 注入兼容 `send(command, args)` 的内存客户端；
- `BullMQQueueDriver`：通过 `options.bullmq` 注入 `{ Queue, Worker, UnrecoverableError }` 替身；
- `RabbitMQQueueDriver`：通过 `options.rabbitmqClient` 或 `options.connection` 注入兼容连接对象。

:::

## 下一步

- 返回 **[快速开始与模块配置](/infra/queue/quick-start)** 或 **[内置驱动与可靠性](/infra/queue/drivers-and-reliability)**。
- 回顾自定义驱动与拦截器实现：**[拦截器、事件、错误与自定义驱动](/infra/queue/custom-extensions)**。
