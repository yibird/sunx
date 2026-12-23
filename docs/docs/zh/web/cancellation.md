# 请求取消

当客户端提前断开连接，或者容器收到 `SIGTERM` 准备优雅停机时，如果下游 `fetch()`、数据库查询或后台循环仍在继续运行，会浪费 CPU 与连接池资源并拖长停机耗时。

Sunx 不引入专有的取消令牌类，而是全栈复用标准 Web **`AbortSignal`**：在 HTTP 层通过 `ctx.signal` / `ctx.onAbort()` 处理请求级取消，通过 `APPLICATION_LIFECYCLE` 处理应用级停机取消；定时调度与任务队列的超时/取消请分别参阅 [定时调度](/infra/schedule/cancellation) 与 [任务队列](/infra/queue/drivers-and-reliability)。

:::tip 需要配置全局超时或单路由 `timeout`？

请求超时（返回 `504`）已单独拆分到 [请求超时](/web/timeouts) 章节。

:::

## HTTP 请求取消

在路由处理器与中间件中，`HttpContext` 暴露了三个协作取消成员：

| 成员 | 签名 | 行为说明 |
| --- | --- | --- |
| `ctx.signal` | `readonly AbortSignal` | **懒分配**：仅在首次读取时创建内部 `AbortController` 并挂载 `request.signal` 监听，不触碰时零开销。客户端断连、主动中止或停机时同步变为 `aborted` |
| `ctx.onAbort(listener)` | `(listener: (reason?: unknown) => void) => () => void` | **懒挂载**：注册取消回调并返回退订函数。若请求已中止则立即调用（异常隔离）；退订后无残留监听且未读取 `ctx.signal` 时自动卸载底层监听 |
| `ctx.abort(reason?)` | `(reason?: unknown) => void` | 主动协作中止当前请求上下文，触发 `ctx.signal` 与所有已注册的 `onAbort` 监听器 |

```ts
import { Controller, Get, type RouteContext } from "@sunxjs/http";

@Controller("/reports")
export class ReportsController {
  @Get("/summary")
  async summary(ctx: RouteContext) {
    const unsubscribe = ctx.onAbort((reason) => {
      console.warn("Report request aborted:", reason);
    });

    try {
      // 将 ctx.signal 透传给下游 fetch / DB 驱动，真正中断在途 I/O
      const res = await fetch("https://analytics.internal/summary", {
        signal: ctx.signal,
      });
      return await res.json();
    } finally {
      unsubscribe();
    }
  }

  @Get("/check")
  check(ctx: RouteContext) {
    if (ctx.query.get("cancel") === "1") {
      ctx.abort(new Error("Cancelled by query flag"));
      return ctx.json({ aborted: ctx.signal.aborted }, { status: 499 });
    }
    return { aborted: false };
  }
}
```

:::warning 取消是协作式的（Cooperative）

`ctx.abort()` **不会**强行杀死正在运行的 JavaScript 函数或忽略 `signal` 的 Promise。你必须把 `ctx.signal` 传递给 `fetch()`、数据库驱动或在循环中检查 `ctx.signal.aborted`，才能真正释放下游连接与算力。

:::

## 应用级停机取消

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
    // onReady 回调必须同步；此处仅启动异步循环，不要返回 async 函数
    this.unsubscribe = this.lifecycle.onReady(() => {
      this.loop = this.runLoop(this.lifecycle.signal);
    });
  }

  private async runLoop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const res = await fetch("https://feeds.internal/events", { signal });
        if (res.ok) {
          // 处理事件批次
        }
      } catch (err) {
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

`onReady()` 回调在应用状态切换为 `running` 之后按注册顺序**同步执行**。若回调内部抛出异常，容器会同步中止 `lifecycle.signal`、上报 `lifecycle.hook.failed` 事件并执行启动回滚。异步工作请在回调内启动后台 Promise 并在 `onApplicationShutdown()` / `dispose()` 中等待结束（详见 [生命周期事件](/guide/core/lifecycle-events)）。

:::

## 组合多个 `AbortSignal`

当一次请求既要响应客户端断开（`ctx.signal`），又要响应进程停机（`lifecycle.signal`）或下游单次调用预算（`AbortSignal.timeout(800)`）时，直接使用 Web 标准 `AbortSignal.any()`：

```ts
const combined = AbortSignal.any([
  ctx.signal,
  lifecycle.signal,
  AbortSignal.timeout(800),
]);

const res = await fetch("https://inventory.internal/stock", { signal: combined });
```

## 取消行为对照表

| 场景 | 信号来源 | 触发原因 |
| --- | --- | --- |
| HTTP 请求 | `ctx.signal` / `ctx.onAbort()` | 客户端断连、主动 `ctx.abort()`、超时、停机中止 |
| 后台 Singleton 服务 | `APPLICATION_LIFECYCLE.signal` | `init()` / `start()` 失败、`stop()`、`close()` |

## 下一步

- 配置全局超时、单路由 `timeout` 与 `504` 处理流程：[请求超时](/web/timeouts)
- 了解应用状态机与启动回滚细节：[生命周期事件](/guide/core/lifecycle-events)
