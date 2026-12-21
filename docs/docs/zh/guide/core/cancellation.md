# 请求取消与超时

当客户端提前断开连接、HTTP 请求触达超时上限、或者容器收到 `SIGTERM` 准备优雅停机时，如果下游 `fetch()`、数据库查询或后台循环仍在盲目跑完，轻则浪费 CPU 与连接池资源，重则拖垮整台实例的停机预算。

Sunx 不引入专有的取消令牌类，而是全栈复用标准 Web **`AbortSignal`**：从 HTTP 请求上下文、应用级 `APPLICATION_LIFECYCLE`，一直贯通到 `@sunxjs/schedule` 定时任务与 `@sunxjs/queue` 异步任务处理器。

## 1. HTTP 请求取消与超时（`@sunxjs/http`）

### 懒分配的 `ctx.signal`、`ctx.onAbort()` 与 `ctx.abort()`

在路由处理器与中间件中，`HttpContext` 暴露了三个协作取消成员：

| 成员 | 签名 | 行为说明 |
|---|---|---|
| `ctx.signal` | `readonly AbortSignal` | **懒分配**：仅在首次读取时创建内部 `AbortController` 并挂载 `request.signal` 监听，不触碰时零开销。客户端断连、请求超时或停机中止时同步变为 `aborted` |
| `ctx.onAbort(listener)` | `(listener: (reason?: unknown) => void) => () => void` | **懒挂载**：注册取消回调并返回取消订阅函数。若请求已中止则立即调用（异常隔离）；若退订后无残留监听且从未读取 `ctx.signal`，自动卸载底层监听 |
| `ctx.abort(reason?)` | `(reason?: unknown) => void` | 主动协作中止当前请求上下文，触发 `ctx.signal` 与所有已注册的 `onAbort` 监听器 |

```ts
import { Controller, Get, type HttpContext } from "@sunxjs/http";

@Controller("/reports")
export class ReportsController {
  // 路由级超时：覆盖 HttpModule.forRoot({ timeout }) 的全局默认值
  @Get("/summary", { timeoutMs: 2_000 })
  async summary(ctx: HttpContext) {
    // 懒挂载取消回调：若客户端断连或触发 2s 超时，立即清理临时状态
    const unsubscribe = ctx.onAbort((reason) => {
      console.warn("Report request aborted:", reason);
    });

    try {
      // 将 ctx.signal 透传给下游 fetch / DB 驱动，确保真正中断在途 I/O
      const res = await fetch("https://analytics.internal/summary", {
        signal: ctx.signal,
      });
      return await res.json();
    } finally {
      // 请求正常结束时取消监听，避免无谓回调或内存滞留
      unsubscribe();
    }
  }

  // 主动取消示例：当业务检查判定无需继续时显式调用 ctx.abort(reason)
  @Get("/check")
  check(ctx: HttpContext) {
    if (ctx.query.get("cancel") === "1") {
      ctx.abort(new Error("Cancelled by query flag"));
      return ctx.json({ aborted: ctx.signal.aborted }, { status: 499 });
    }
    return { aborted: false };
  }
}
```

### 全局超时与单路由 `timeoutMs`（返回 `504`）

`@sunxjs/http` 在全局与单路由两个层级支持请求超时控制：

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { ReportsController } from "./reports.controller.ts";

export const AppModule = defineModule({
  name: "AppModule",
  imports: [
    HttpModule.forRoot({
      controllers: [ReportsController],
      timeout: 15_000, // 全局默认请求超时（毫秒）；默认 30_000，设 0 关闭全局超时
    }),
  ],
  providers: [ReportsController],
});
```

- 在路由装饰器的第二个参数（`RouteSchemas`）中传入 `timeoutMs` 即可按路由覆盖：例如 `@Get("/export", { timeoutMs: 60_000 })` 或 `@Get("/stream", { timeoutMs: 0 })`（`0` 表示该路由禁用超时）。
- `@Sse()` 长连接路由默认将 `timeoutMs` 设为 `0`（不施加短请求超时），并在流关闭或停机时自动触发 `ctx.abort()`。
- **超时触发时的完整链路**：服务器构造 `new HttpError(504, "Request timed out")` → 调用 `ctx.abort(err)` 通知所有下游 `ctx.signal` / `onAbort` → 经由 `ErrorFilter` 返回 HTTP **`504`** → 若请求未延迟释放作用域，立即调用 `ctx.dispose()`。

:::warning 取消是协作式的（Cooperative）

`ctx.abort()` 与超时 `504` **不会**强行杀死正在运行的 JavaScript 函数或未绑定 `signal` 的 Promise。你必须把 `ctx.signal` 传递给 `fetch()`、数据库驱动或定期检查 `ctx.signal.aborted`，才能真正释放下游连接与算力。

:::

## 2. 应用级生命周期取消：`APPLICATION_LIFECYCLE`

对于贯穿整个进程生命周期的后台消费者、长轮询或缓存刷新器，注入内建保留 Token `APPLICATION_LIFECYCLE`（类型 `ApplicationLifecycle`）：

```ts
export interface ApplicationLifecycle {
  /** 初始化/启动失败，或开始 stop() / close() 时同步中止。 */
  readonly signal: AbortSignal;
  /** 所有 bootstrap 与 onApplicationReady 成功后按注册顺序同步调用；已就绪则立即调用，已中止则忽略。 */
  onReady(callback: () => void): () => void;
}
```

```ts
import {
  APPLICATION_LIFECYCLE,
  Injectable,
  type ApplicationLifecycle,
  type Disposable,
  type OnModuleInit,
} from "@sunxjs/core";

@Injectable(APPLICATION_LIFECYCLE)
export class FeedPoller implements OnModuleInit, Disposable {
  private unsubscribe?: () => void;
  private loop?: Promise<void>;

  constructor(private readonly lifecycle: ApplicationLifecycle) {}

  onModuleInit() {
    // 注意：onReady 回调必须同步；此处仅负责启动异步循环，不要返回 async 函数
    this.unsubscribe = this.lifecycle.onReady(() => {
      this.loop = this.runLoop(this.lifecycle.signal);
    });
  }

  private async runLoop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        // 将应用级 signal 传入下游请求，停机时立即唤醒并退出
        const res = await fetch("https://feeds.internal/events", { signal });
        if (res.ok) {
          // 处理事件批次
        }
      } catch (err) {
        // 停机触发的中止不是业务错误，直接结束循环
        if (signal.aborted) return;
        console.error("Feed poll failed:", err);
      }

      // 可被 signal 立刻打断的退避等待
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(resolve, 5_000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  async dispose() {
    this.unsubscribe?.();
    await this.loop;
  }
}
```

:::info `onReady(callback)` 必须同步

`onReady()` 的回调在应用状态切换为 `running` 之后按注册顺序**同步执行**。如果回调内部直接抛出异常，容器会立即同步中止 `lifecycle.signal`、上报 `lifecycle.hook.failed` 诊断事件、抛出 `LifecycleError`，并执行启动回滚。需要执行异步工作时，请在回调内启动后台 Promise 并在 `onApplicationShutdown()` / `dispose()` 中等待它结束（详见 [生命周期事件](/guide/core/lifecycle-events)）。

:::

## 3. 组合信号与后台任务传播

### 组合多个 `AbortSignal`（`AbortSignal.any` / `AbortSignal.timeout`）

当一次 HTTP 请求既要响应客户端断开（`ctx.signal`），又要受进程停机（`lifecycle.signal`）或下游单次调用预算（`AbortSignal.timeout(800)`）约束时，直接使用 Bun 原生支持的 Web 标准组合器：

```ts
// 任意一个信号中止（客户端断开、路由超时、应用停机或下游 800ms 预算耗尽）都会立即取消 fetch
const combined = AbortSignal.any([
  ctx.signal,
  lifecycle.signal,
  AbortSignal.timeout(800),
]);

const res = await fetch("https://inventory.internal/stock", { signal: combined });
```

### 在 `@sunxjs/schedule` 定时任务中响应超时与停机

`@sunxjs/schedule` 为每个 `@Cron`、`@Interval` 和 `@Once` 方法传入 `ScheduleTaskContext`，其中的 `context.signal` 会在单次 `timeout` 到期、任务暂停/移除或调度器停机时自动中止（详见 [定时调度](/infra/schedule)）：

```ts
import { Injectable } from "@sunxjs/core";
import { Interval, type ScheduleTaskContext } from "@sunxjs/schedule";

@Injectable()
export class DigestJob {
  // 单次执行超过 5s 自动中止 context.signal 并记录超时
  @Interval(60_000, { id: "digest.sync", timeout: 5_000 })
  async sync(context: ScheduleTaskContext) {
    for (const tenantId of ["t1", "t2", "t3"]) {
      // 在长循环的关键节点检查信号，及时退出
      if (context.signal.aborted) return;

      await fetch(`https://api.internal/digest/${tenantId}`, {
        method: "POST",
        signal: context.signal,
      });
    }
  }
}
```

### 在 `@sunxjs/queue` 队列处理器中响应取消

`@sunxjs/queue` 为每次消费构造不可变的 `JobContext<T>`，同时携带 `job.signal`（任务超时或 Worker 关闭时中止）和独立作用域 `job.scope`（详见 [任务队列](/infra/queue)）：

```ts
import { Injectable } from "@sunxjs/core";
import { Process, Processor, type JobContext } from "@sunxjs/queue";

interface ExportPayload {
  readonly reportId: string;
}

@Injectable()
@Processor("exports")
export class ExportsProcessor {
  @Process("report.generate")
  async handle(job: JobContext<ExportPayload>) {
    // 透传 job.signal，确保超时或停机时立即中止远程导出请求
    const res = await fetch(`https://exporter.internal/${job.data.reportId}`, {
      method: "POST",
      signal: job.signal,
    });
    if (!res.ok) {
      throw new Error(`Export failed with HTTP ${res.status}`);
    }
    job.log("Export finished", { reportId: job.data.reportId });
  }
}
```

## 取消行为对照一览

| 场景 | 信号来源 | 触发原因 | 自动行为 |
|---|---|---|---|
| HTTP 请求 | `ctx.signal` / `ctx.onAbort()` | 客户端断连、主动 `ctx.abort()`、超时、停机中止 | 超时返回 `504` 并释放请求作用域 |
| 后台 Singleton 服务 | `APPLICATION_LIFECYCLE.signal` | `init()` / `start()` 失败、`stop()`、`close()` | 同步中止并丢弃未执行 `onReady` 回调 |
| 定时调度任务 | `ScheduleTaskContext.signal` | 单次 `timeout`、暂停/移除、调度器停止 | 标记任务超时/停止并上报事件 |
| 队列消费任务 | `JobContext.signal` | 任务超时、Worker/应用停止 | 中止信号并在结束后自动释放 `job.scope` |

## 下一步

- 了解应用状态机、`closeTimeout` 与启动回滚细节：[生命周期事件](/guide/core/lifecycle-events)
- 深入学习 HTTP 服务器与路由配置：[Web 概览](/web/overview)
- 探索定时任务与队列完整能力：[定时调度](/infra/schedule)、[任务队列](/infra/queue)
