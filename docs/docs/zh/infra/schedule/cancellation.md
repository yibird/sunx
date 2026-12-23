---
title: 超时控制与协作取消
---

# 超时控制与协作取消

JavaScript / TypeScript 无法从外部强行终止正在执行的异步函数。`@sunxjs/schedule` 通过标准的 `context.signal`（`AbortSignal`）建立协作式取消协议，并结合物理并发槽位保护与确定性优雅停机排空，确保慢任务与停机过程始终可控。

## 超时配置与精确语义

可以在模块级设置全局默认 `timeout`（毫秒），也可以在单条装饰器或动态定义上覆盖（合法范围：`1` 至 `2_147_483_647`）：

```ts
ScheduleModule.forRoot({ timeout: 30_000 });           // 模块级默认 30s
@Cron("0 * * * *", { id: "slow.job", timeout: 120_000 }) // 单条覆盖为 120s
```

当单次执行耗时达到 `timeout` 时，调度器会按以下确定性步骤处理：

1. **中止信号**：立即以 `new ScheduleTimeoutError(id, timeout)` 作为 `signal.reason` 触发 `context.signal` 中止。
2. **立即逻辑结算**：产出 `status: "timed-out"` 的 `ScheduleRunResult`，递增 `stats.timedOut`，更新 `stats.lastFinishedAt` / `stats.lastDuration` / `stats.lastError`，发布 `schedule.timedOut` 事件，并旁路回调 `onError`（`timedOut: true`）。
3. **一次性任务终态**：若该条目为 `kind: "once"`，立刻转入 `"failed"` 终态并取消定时器。
4. **物理并发槽位保护**：在底层任务 Promise 真正物理落定之前，**该执行会继续占用 `stats.activeRuns` 与并发配额**。即使任务代码忘记检查 `signal`，失控的慢任务也不会在每次新 tick 到来时无限叠加拖垮进程；待底层 Promise 最终落定后，调度器释放并发槽位并记录一条 `schedule.afterTimeoutSettled` 调试日志。

:::info 超时后的物理槽位与重试边界

如果一个配置了 `overlap: "skip"` 与 `timeout: 5_000` 的任务在第 5 秒超时、但底层网络调用到第 12 秒才返回，那么第 5–12 秒期间新到达的 tick 会因 `activeRuns === 1` 而被跳过（`reason: "overlap"`），直到第 12 秒底层 Promise 真正落定后才会放行下一次触发。

:::

## 区分取消原因与透传 `context.signal`

`context.signal` 会在以下两种场景下变为 `aborted === true`：

| 取消来源 | `ctx.signal.reason` 类型 | 触发条件 |
|---|---|---|
| **执行超时** | `ScheduleTimeoutError`（含 `id` 与 `timeout` 属性） | 执行耗时达到配置的 `timeout` |
| **主动中止** | `DOMException("Schedule execution aborted.", "AbortError")` | `pause(id, { abortRunning: true })`、`remove(id, { abortRunning: true })`、`stop({ abortRunning: true })` 或 `dispose()` |

编写支持协作取消的定时任务时，遵循两条原则：在循环/批次边界显式检查 `ctx.signal.aborted`，并将 `ctx.signal` 透传给支持 `AbortSignal` 的底层 I/O（如 `fetch`、HTTP 客户端或数据库驱动）：

```ts
// demo-cancellation.ts — 运行命令：bun run demo-cancellation.ts
import {
  createScheduler,
  ScheduleTimeoutError,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

function abortableDelay(duration: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, duration);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function syncInventoryBatch(ctx: ScheduleTaskContext): Promise<void> {
  const pages = [1, 2, 3, 4, 5];

  for (const page of pages) {
    // 1. 在批次边界检查取消状态并区分原因
    if (ctx.signal.aborted) {
      if (ctx.signal.reason instanceof ScheduleTimeoutError) {
        console.warn(`[${ctx.id}] stopped early: timeout (${ctx.signal.reason.timeout}ms)`);
      } else {
        console.warn(`[${ctx.id}] stopped early: external abort`);
      }
      return;
    }

    // 2. 将 signal 透传给可取消的异步 I/O（真实业务中传给 fetch / DB 客户端）
    console.log(`[${ctx.id}] syncing page ${page}...`);
    await abortableDelay(80, ctx.signal);
  }
}

await using scheduler = createScheduler({ keepAlive: false });

scheduler.interval("inventory.sync", 60_000, syncInventoryBatch, {
  timeout: 180,
});

await scheduler.start();
const result = await scheduler.trigger("inventory.sync");
console.log("result:", result.status, "duration:", result.duration, "error:", result.error);
```

## 通过 `pause()` 与 `remove()` 控制在途任务

`pause(id, options?)` 和 `remove(id, options?)` 均支持可选的 `{ abortRunning?: boolean }`（默认均为 `false`）：

- **`abortRunning: false`（默认）**：仅取消未来的定时触发，允许当前正在运行的实例自然跑完。对于 `remove(id)`，即使条目已从注册表删除，其在途执行仍受调度器级 `#activeRuns` 集合追踪，在 `stop()` / `dispose()` 时依旧会被等待排空或中止。
- **`abortRunning: true`**：取消未来触发的同时，立即向该条目当前所有活动执行发送 `AbortError` 中止信号。

```ts
// 温和暂停：不再触发新周期，但让当前执行自然结束
scheduler.pause("inventory.sync");

// 强制暂停并通知在途执行尽快退出
scheduler.pause("inventory.sync", { abortRunning: true });

// 移除条目并中止在途执行
scheduler.remove("inventory.sync", { abortRunning: true });
```

## 优雅停机排空（Graceful Shutdown）

当应用调用 `app.stop()` / `app.close()`，或独立调用 `scheduler.stop(options?)` / `scheduler.close(options?)` 时，调度器会按以下 7 步确定性排空：

```text
1. 状态切为 "stopping"，发布 scheduler.stopping 事件
2. 立即 disarm 全部已注册条目的 Cron / Timer 句柄（不再产生任何新触发）
3. 抓取调度器级全部活动执行快照（包含此前已被 remove() 移出注册表的在途执行）
4. 若 abortRunning === true（默认），向全部活动执行发送 AbortError 中止信号
5. 在 shutdown.timeout（默认 10_000ms）内等待全部活动执行物理落定
6. 若超时仍有未落定任务，记录 scheduler.stopTimeout 告警日志；
   状态切为 "stopped"，发布 scheduler.stopped({ unfinished })，并释放任务引用与遥测订阅
7. close() / onModuleDestroy() 随后幂等执行 dispose()，清理全部超时定时器与注册表
```

### `ScheduleShutdownOptions` 与 `StopOptions`

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `timeout` | `number` | `10_000`（`StopOptions` 默认回退到模块 `shutdown.timeout`） | 等待活动执行物理落定的最长时间（毫秒，`1` 至 `2_147_483_647`） |
| `abortRunning` | `boolean` | `true`（`StopOptions` 默认回退到模块 `shutdown.abortRunning`） | 停机时是否向所有活动执行发送 `AbortError` 中止信号 |

```ts
// demo-graceful-shutdown.ts — 运行命令：bun run demo-graceful-shutdown.ts
import { createEventBus } from "@sunxjs/core";
import { createScheduler, SCHEDULE_EVENTS } from "@sunxjs/schedule";

const events = createEventBus();
events.on(SCHEDULE_EVENTS.SchedulerStopped, (payload) => {
  console.log("[event] scheduler.stopped:", payload);
});

const scheduler = createScheduler({
  keepAlive: false,
  events,
  shutdown: {
    timeout: 8_000,      // 应小于 @sunxjs/core 的 closeTimeout，留出停机余量
    abortRunning: true,  // 默认 true；若希望尽量等任务自然跑完，可设为 false
  },
});

scheduler.interval("export.job", 60_000, async ({ signal }) => {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        console.log("[export.job] flushed partial state and exited cleanly");
        resolve();
      },
      { once: true },
    );
  });
});

await scheduler.start();
const running = scheduler.trigger("export.job");
await Bun.sleep(50);

// 单次 stop() / close() 可按需覆盖模块默认 shutdown 配置
await scheduler.close({ timeout: 3_000, abortRunning: true });
console.log("final run result:", (await running).status);
```

:::tip 停机超时与 Core `closeTimeout` 的配合

在 `@sunxjs/core` 应用中，请确保 `ScheduleModule` 的 `shutdown.timeout` **小于** 应用级停机超时预算（并留出数据库/Redis 关闭时间），否则进程外层强制退出会截断 `scheduler.stopped` 事件与日志落盘。

:::

## 下一步

- 查看完整的 `wrapExecution` 钩子、`ScheduleLock` 分布式锁、`onError`、12 个 `SCHEDULE_EVENTS`、全部 9 个 `ScheduleError` 及 `Schedule → @sunxjs/queue` 集群架构：继续阅读 **[钩子、事件、错误与分布式实践](/infra/schedule/extensions-and-patterns)**。
- 返回 **[Scheduler 核心类与动态调度](/infra/schedule/runtime-control)** 回顾动态管理与并发策略。
