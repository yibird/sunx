---
title: 编程式幂等与后台任务
---

# 编程式幂等与后台任务

许多重复执行根本不发生在 HTTP 入口：

- **后台消息队列（`@sunxjs/queue`）**天生是「至少一次投递（at-least-once）」。Worker 崩溃、超时重试或跨节点接管都会把同一条任务再次投递给消费者。
- **第三方 Webhook**（Stripe、微信支付、GitHub）只要超时没收到 `200 OK`，就会在接下来数小时至 72 小时内反复重推同一个事件 ID。

在这些非 HTTP 场景中，直接注入或创建 `IdempotencyService`，使用 **`idempotency.execute(options, fn)`** 或底层 **`idempotency.begin(options)`** 即可实现精确一次（effectively-once）执行。

---

## 一、`IdempotencyService` 核心方法一览

| 方法 | 签名 | 说明 |
|---|---|---|
| `execute(options, fn)` | `Promise<IdempotencyExecuteResult<T>>` | 高层封装：自动抢锁 → 后台续租 → 成功提交完成态 → 抛错自动释放锁；返回 `{ key, replayed, value }` |
| `begin(options)` | `Promise<IdempotencyBeginResult<T>>` | 底层手动编排：返回 `{ status: "acquired", lock }`、`{ status: "replayed", record, waited }` 或 `{ status: "bypassed", reason, error }` |
| `get(key)` | `Promise<IdempotencyRecord<T> \| undefined>` | 查询活跃记录快照（用于运维排查） |
| `delete(key)` | `Promise<boolean>` | 主动删除活跃记录（用于运维人工重置） |
| `close()` | `Promise<void>` | 清理全部后台心跳定时器并按 `ownsStore` 释放存储 |

### `IdempotencyExecuteOptions` 常用选项

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `key` | `string` | **必填** | 全局唯一幂等键（建议带业务域前缀，如 `worker:receipt:${orderId}`） |
| `fingerprint` | `string` | `undefined` | 负载指纹；同 Key 不同指纹将抛出 `IdempotencyPayloadMismatchError` |
| `ttlMs` | `number` | 服务默认值（24h） | 覆盖本次完成态结果保留时长 |
| `lockTtlMs` | `number` | 服务默认值（30s） | 覆盖本次处理中锁租约时长 |
| `renewIntervalMs` | `number` | `Math.floor(lockTtlMs / 3)` | 后台自动调用 `store.extend()` 的心跳间隔；`0` 表示关闭 |
| `onConflict` | `"reject" \| "wait"` | `"reject"` | 遇到并发执行中的同 Key 请求时直接拒还是轮询等待 |
| `signal` | `AbortSignal` | `undefined` | 联动队列停机 / 任务超时取消信号 |

---

## 二、场景 A：在 `@sunxjs/queue` 消费者中防止重复发信 / 重复入账

下面的 `@Processor` 将 `IdempotencyService` 注入后台任务处理器。长任务运行期间自动按 `renewIntervalMs` 续租，同时联动 `job.signal`；若中途抛错，锁会自动释放以便队列下次重试：

```ts
import { Injectable } from "@sunxjs/core";
import { IdempotencyService } from "@sunxjs/idempotency";
import { Process, Processor, type JobContext } from "@sunxjs/queue";

interface ReceiptJob {
  readonly orderId: string;
  readonly email: string;
  readonly amountCents: number;
}

@Injectable(IdempotencyService)
@Processor("receipts")
export class ReceiptProcessor {
  constructor(private readonly idempotency: IdempotencyService) {}

  @Process("send-receipt")
  async handle(job: JobContext<ReceiptJob>): Promise<void> {
    const result = await this.idempotency.execute(
      {
        // 用业务唯一单号构造幂等键，防止队列至少一次投递造成重复发信
        key: `worker:receipt:${job.data.orderId}`,
        // 校验关键业务参数指纹，防止不同金额复用同一单号
        fingerprint: `${job.data.email}:${job.data.amountCents}`,
        ttlMs: 7 * 24 * 60 * 60 * 1000, // 7 天内不重复开具收据
        lockTtlMs: 30_000,              // 处理中锁租约 30s
        renewIntervalMs: 10_000,        // 长任务期间每 10s 自动调用 store.extend() 续租
        signal: job.signal,             // 联动队列停机 / 任务超时取消信号
      },
      async () => {
        // 仅首次抢锁成功时真正生成 PDF 收据并发送邮件；
        // 若此处抛错，IdempotencyService 会自动 release 锁，允许队列安全重试
        return { sentAt: new Date().toISOString() };
      },
    );

    if (result.replayed) {
      job.log("Receipt already issued; skipped duplicate delivery", {
        orderId: job.data.orderId,
      });
    }
  }
}
```

---

## 三、场景 B：Stripe Webhook 事件去重（独立脚本 / 无 DI 容器）

无需 DI 容器也可以直接调用 `createIdempotencyService()`。下面以 Stripe `event.id` 为幂等键实现去重，并演示 `get()` 与 `delete()` 运维方法：

```ts
import { createIdempotencyService } from "@sunxjs/idempotency";

interface StripeWebhookEvent {
  readonly id: string;
  readonly type: "payment_intent.succeeded";
  readonly orderId: string;
  readonly amountCents: number;
}

const idempotency = createIdempotencyService({
  ttlMs: 72 * 60 * 60 * 1000, // 覆盖 Stripe 最长 72 小时重试窗口
  lockTtlMs: 30_000,          // 处理中锁租约 30s（默认每 10s 自动续租）
});

let fulfillCount = 0;

async function handleStripeWebhook(event: StripeWebhookEvent) {
  return idempotency.execute(
    {
      key: `webhook:stripe:${event.id}`,
      fingerprint: `${event.type}:${event.orderId}:${event.amountCents}`,
    },
    async () => {
      fulfillCount += 1;
      return { fulfilled: true, orderId: event.orderId, attempt: fulfillCount };
    },
  );
}

const event: StripeWebhookEvent = {
  id: "evt_1Qx8a92eZvKYlo2C",
  type: "payment_intent.succeeded",
  orderId: "ord_2026",
  amountCents: 19900,
};

try {
  // 1. 首次投递：真实发货一次 -> replayed: false
  const first = await handleStripeWebhook(event);
  console.log("1st:", first);

  // 2. Stripe 重推同一事件：直接重放上次结果 -> replayed: true，不重复发货！
  const duplicate = await handleStripeWebhook(event);
  console.log("2nd:", duplicate);

  // 3. 运维排查与人工重置
  const snapshot = await idempotency.get(`webhook:stripe:${event.id}`);
  console.log("State:", snapshot?.state, "Fulfill count:", fulfillCount); // -> "completed", 1
  await idempotency.delete(`webhook:stripe:${event.id}`);
} finally {
  await idempotency.close();
}
```

---

## 四、场景 C：自定义中间件手动编排（`begin()` + `IdempotencyLockHandle`）

如果你正在为 RPC、WebSocket 或 gRPC 编写自定义幂等拦截器，可以调用底层 `begin()` 手动控制提交与释放时机：

```ts
const outcome = await idempotency.begin({
  key: `rpc:transfer:${requestId}`,
  fingerprint: payloadHash,
  lockTtlMs: 30_000,
});

if (outcome.status === "replayed") {
  // 直接返回缓存结果
  return outcome.record.value;
}

if (outcome.status === "bypassed") {
  // fail-open 降级放行：直接执行业务
  return await runBusiness();
}

// status === "acquired"：持有带后台自动续租的 IdempotencyLockHandle
try {
  const result = await runBusiness();
  // 以栅栏令牌原子提交完成态，自动停止心跳
  await outcome.lock.complete(result, 24 * 60 * 60 * 1000);
  return result;
} catch (error) {
  // 业务失败：以栅栏令牌原子释放锁，允许客户端重试
  await outcome.lock.release("handler-error");
  throw error;
}
```

---

## 下一步

- [事件、错误、自定义存储与契约测试](./events-errors-and-testing) —— 编写自定义 `IdempotencyStore`（含 `bun:sqlite` 完整实现）、运行契约测试并查阅错误与事件参考。
