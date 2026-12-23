---
title: 入队、强类型队列与作业管理
---

# 入队、强类型队列与作业管理

`@sunxjs/queue` 通过轻量门面 `Queue<T>` 与强类型门面 `TypedQueue<Jobs>` 提供统一的生产者与运维 API。所有门面均由 `queueManager.queue(...)` 按队列名缓存复用，并在提交给底层驱动前完成**参数校验、诚实能力校验、负载序列化与 `onEnqueue` 拦截器执行**。

## 强类型队列：`defineQueue()` 与 `TypedQueue<Jobs>`

相比使用松散的字符串队列名，`defineQueue<Jobs>(name)` 可以把**队列名、任务名联合类型与每类任务的负载结构**封装为一份单一事实来源（Single Source of Truth）：

```ts
// queues/email.queue.ts
import { defineQueue } from "@sunxjs/queue";

export interface EmailJobs {
  readonly "send-welcome": { readonly userId: string; readonly email: string };
  readonly "send-invoice": {
    readonly invoiceId: string;
    readonly email: string;
    readonly amountCents: number;
  };
}

// 运行时仅是一个极轻量的冻结描述对象：{ "~sunx.queue": "definition", name: "emails" }
export const EmailQueue = defineQueue<EmailJobs>("emails");
```

将同一个 `EmailQueue` 描述符同时传给生产者 `queueManager.queue(EmailQueue)`、装饰器 `@Processor(EmailQueue)` 与函数式 `queueManager.registerWorker(EmailQueue, "send-welcome", ...)` 后，TypeScript 会在编译期自动校验任务名拼写与负载字段：

```ts
// producers-demo.ts — 运行命令：bun run producers-demo.ts
import { createQueueManager, defineQueue } from "@sunxjs/queue";

interface EmailJobs {
  readonly "send-welcome": { readonly userId: string; readonly email: string };
  readonly "send-invoice": { readonly invoiceId: string; readonly amountCents: number };
}

const EmailQueue = defineQueue<EmailJobs>("emails");

await using manager = createQueueManager();
const emails = manager.queue(EmailQueue); // 类型自动推导为 TypedQueue<EmailJobs>

// 1. 单条强类型入队：第二个参数必须严格匹配 "send-welcome" 的数据结构
const welcome = await emails.enqueue(
  "send-welcome",
  { userId: "u_100", email: "alice@example.com" },
  {
    jobId: "welcome:u_100",
    deduplicationTtl: 60_000,
    priority: 1,
    headers: { "x-origin": "signup" },
  },
);
console.log("Enqueued:", welcome);
// { id: "welcome:u_100", queue: "emails", name: "send-welcome", deduplicated: false }

// 2. 强类型批量入队（TypedEnqueueBatchItem<EmailJobs>）：每条按 name 自动关联 data 类型
const batch = await emails.enqueueBatch([
  {
    name: "send-welcome",
    data: { userId: "u_101", email: "bob@example.com" },
    options: { delay: 500 },
  },
  {
    name: "send-invoice",
    data: { invoiceId: "inv_2026_01", amountCents: 9900 },
    options: { priority: 0, maxAttempts: 5 },
  },
]);
console.log("Batch size:", batch.length); // 2

// 3. 传统字符串队列名同样受支持（适合单负载类型或动态队列名场景）
const rawQueue = manager.queue<{ raw: string }>("legacy-events");
await rawQueue.enqueue("ping", { raw: "hello" });
```

### `Queue<T>` vs `TypedQueue<Jobs>` 选型对比

| 维度 | `queueManager.queue<T>("name")` → `Queue<T>` | `queueManager.queue(def)` → `TypedQueue<Jobs>` |
|---|---|---|
| 队列名来源 | 字符串字面量或动态变量 | `defineQueue<Jobs>(name)` 冻结定义对象 |
| 任务名与负载关联 | 所有任务共用同一泛型 `T` | 按任务名 `K extends keyof Jobs` 精确绑定 `Jobs[K]` |
| `enqueueBatch()` 类型 | `readonly EnqueueBatchItem<T>[]` | `readonly TypedEnqueueBatchItem<Jobs>[]`（判别联合） |
| `getJob()` / `listDeadLetters()` 返回负载类型 | `T` | `Jobs[keyof Jobs]` |
| 适用场景 | 动态多租户队列名、单一任务类型队列 | 绝大多数业务队列（推荐默认使用） |

## 入队选项（`EnqueueOptions`）与返回值

### `EnqueueOptions` 参数参考

| 选项 | 类型 | 要求的能力 / 约束 | 说明 |
|---|---|---|---|
| `jobId` | `string` | `capabilities.deduplication`；非空、无控制字符、长度 ≤ 256 | 自定义任务 ID，同时作为去重键（`deduplicationKey`）；省略时自动生成 `crypto.randomUUID()` |
| `delay` | `number` | `delay > 0` 要求 `capabilities.delay`；整数 `0..2_147_483_647` | 延迟投递毫秒数；`0` 表示立即就绪 |
| `priority` | `number` | `capabilities.priority`；非负安全整数 | 任务优先级，**数值越小优先级越高**（如 `0` 优先于 `10`） |
| `maxAttempts` | `number` | 整数 `>= 1` | 最大尝试次数（包含首次执行）；覆盖 Worker / 模块默认值 |
| `backoff` | `QueueBackoffOptions` | `{ type: "fixed" \| "exponential", delay, maxDelay?, jitter? }` | 单条任务重试退避策略 |
| `timeout` | `number` | 整数 `1..2_147_483_647` | 单次执行超时毫秒数；超时后中止 `job.signal` |
| `deduplicationTtl` | `number` | 整数 `1..2_147_483_647` | 去重窗口毫秒数（如 Redis `SET NX PX` 过期时间；不传则使用驱动默认 24 小时） |
| `headers` | `Readonly<Record<string, string>>` | 纯对象，值必须为 `string` | 随任务传递的只读元数据头，可在 `onEnqueue` 拦截器中补充 |
| `driverOptions` | `Readonly<Record<string, unknown>>` | 纯对象 | 驱动专有逃生口参数（如 RabbitMQ 的 `exchange`、`routingKey`、`persistent`、`headers`） |

:::info 命名与校验规则（Fail-Closed）

- **队列名**：非空字符串、长度 ≤ 128、不含任何空白字符或控制字符，否则抛出 `QueueDefinitionError`。
- **任务名 / `jobId`**：非空且非纯空白字符串、长度 ≤ 256、不含控制字符，否则抛出 `QueueDefinitionError`。
- **批量入队原子预校验**：`enqueueBatch(items)` 会先为**全部条目**构建信封（校验参数、能力与序列化）再提交给驱动；如果任意一条非法，会在调用驱动前直接抛出异常，不会产生部分入队。若底层驱动实现了 `enqueueBatch()`（如 Redis Lua 批处理、BullMQ `addBulk`），管理器会自动走批量通道，否则按序回退到 `enqueue()`。

:::

### `EnqueuedJob` 返回结构

`enqueue()` 返回冻结的 `EnqueuedJob` 对象（`enqueueBatch()` 返回冻结数组）：

```ts
export interface EnqueuedJob {
  readonly id: string;           // 最终生效的任务 ID（命中去重时为已存在任务的 ID）
  readonly queue: string;        // 队列名称
  readonly name: string;         // 任务名称
  readonly deduplicated: boolean; // 是否命中幂等去重而跳过重复写入
}
```

## 作业查询、移除、统计与流控

在对应能力声明为 `true` 的驱动上，`Queue<T>` / `TypedQueue<Jobs>` 提供完整的作业检查与在线流控能力：

```ts
const billing = queues.queue<{ orderId: string }>("billing");

// 1. 按 ID 查询任务快照（要求 capabilities.jobLookup === true）
const record = await billing.getJob("charge:ORD-1001");
if (record) {
  console.log({
    status: record.status, // "waiting" | "delayed" | "active" | "completed" | "failed" | "dead-lettered"
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    availableAt: record.availableAt,
    failedReason: record.failedReason,
    data: record.data,
  });
}

// 2. 按 ID 移除任务（要求 capabilities.jobLookup === true；已存在并删除返回 true，不存在返回 false）
const removed = await billing.removeJob("charge:ORD-1001");

// 3. 获取实时队列统计快照（要求 capabilities.stats === true）
const stats = await billing.getStats();
console.log(stats);
// { queue: "billing", waiting: 3, delayed: 1, active: 2, completed: 42, failed: 1, deadLettered: 1, paused: false }

// 4. 在线暂停与恢复消费（同时控制本地订阅与底层驱动）
await billing.pause();
await billing.resume();
```

### `JobRecord<T>` 与 `QueueStats` 字段说明

| `JobRecord<T>` 字段 | 类型 | 说明 |
|---|---|---|
| `id` / `queue` / `name` | `string` | 任务 ID、队列名、任务名 |
| `data` | `T` | 已反序列化的任务负载 |
| `headers` | `Readonly<Record<string, string>>` | 任务元数据头 |
| `status` | `JobStatus` | `"waiting" \| "delayed" \| "active" \| "completed" \| "failed" \| "dead-lettered"` |
| `attempt` / `maxAttempts` | `number` | 已尝试次数与最大允许尝试次数 |
| `priority` / `delay` | `number \| undefined` | 优先级与延迟毫秒数（仅在设置时出现） |
| `createdAt` / `availableAt` | `number` | 入队时间与可消费时间戳（epoch ms） |
| `startedAt` / `finishedAt` | `number \| undefined` | 开始与结束时间戳（epoch ms） |
| `failedReason` | `string \| undefined` | 最近一次失败原因摘要 |

`QueueStats` 包含 `queue`、`waiting`、`delayed`、`active`、`completed`、`failed`、`deadLettered` 与 `paused`（`boolean`）8 个只读字段。

## 死信队列（DLQ）运维

当任务耗尽全部重试次数或抛出 `UnrecoverableJobError` 时，在支持 `capabilities.deadLetter === true` 的驱动上会自动路由至死信队列，可通过以下 3 个方法完成排查、重放与清理：

| 方法 | 参数 | 返回值 | 说明 |
|---|---|---|---|
| `listDeadLetters(options?)` | `{ limit?: number; offset?: number }`（默认 `limit: 100`（上限 `10_000`），`offset: 0`） | `Promise<readonly DeadLetterRecord<T>[]>` | 分页列出死信记录（含反序列化后的 `data`、`attempts`、`maxAttempts`、`reason`、`failedAt`、`createdAt`） |
| `replayDeadLetter(id)` | `id: string` | `Promise<boolean>` | 将指定死信任务重置尝试次数并重新投递回主队列（成功返回 `true`，找不到返回 `false`；停机中抛 `QueueStoppedError`） |
| `purgeDeadLetters()` | — | `Promise<number>` | 清空队列中的全部死信记录，返回实际删除条数 |

### 完整示例：死信排查与定点重放

```ts
// dlq-ops.ts — 运行命令：bun run dlq-ops.ts
import { createQueueManager, UnrecoverableJobError } from "@sunxjs/queue";

await using manager = createQueueManager();
let gatewayHealthy = false;

manager.registerWorker<{ invoiceId: string }>("invoices", async (job) => {
  if (!gatewayHealthy) {
    throw new UnrecoverableJobError("Tax service config missing");
  }
  console.log("Replayed invoice succeeded:", job.data.invoiceId);
});

await manager.start();
const invoices = manager.queue<{ invoiceId: string }>("invoices");

await invoices.enqueue("issue", { invoiceId: "INV-501" }, { jobId: "inv-501" });
await Bun.sleep(40);

// 1. 列出死信并检查失败原因
const deadLetters = await invoices.listDeadLetters({ limit: 20, offset: 0 });
console.log("Dead letters:", deadLetters.map((d) => ({ id: d.id, reason: d.reason, attempts: d.attempts })));

// 2. 修复问题后定点重放
gatewayHealthy = true;
const replayed = await invoices.replayDeadLetter("inv-501");
console.log("Replayed:", replayed); // true
await Bun.sleep(40);

// 3. 如有积压的历史无效死信，可批量清空
const purged = await invoices.purgeDeadLetters();
console.log("Purged remaining:", purged); // 0
```

:::tip 驱动不支持时的诚实反馈

在不支持某项能力的驱动上调用对应方法（例如在 `RabbitMQQueueDriver` 上调用 `getJob()` / `removeJob()` 或传入 `jobId` 去重，或在 `RedisQueueDriver` 上传入 `priority`），运行时会立即抛出 `QueueCapabilityError`，调用方可通过 `queue.capabilities` 在运行前做显式能力判断。

:::

## 下一步

- **[处理器装饰器与 Worker](/infra/queue/processors-and-workers)**：学习 `@Processor` / `@Process`、函数式 `registerWorker()`、`JobContext<T>` 与惰性任务作用域。
- **[内置驱动与可靠性](/infra/queue/drivers-and-reliability)**：查看 4 种内置驱动的详细能力矩阵与重试退避机制。
