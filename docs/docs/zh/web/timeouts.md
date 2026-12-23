# 请求超时

`@sunxjs/http` 在 **全局**、**Controller** 与 **单路由** 三个层级提供开箱即用的请求超时控制（全项目时间单位统一为毫秒）。超过 `>= 1,000` 毫秒的超时自动由内部 O(1) 粗粒度时间轮统一调度，避免为每个在途请求创建独立定时器。

:::tip 需要处理客户端断连或停机信号？

协作式 `ctx.signal`、`ctx.onAbort()`、`APPLICATION_LIFECYCLE` 与后台任务传播请查阅 [请求取消](/web/cancellation)。

:::

## 优先级规则

超时解析严格遵循以下优先级（**显式传入 `0` 表示禁用该层及更低层级的超时**）：

```text
路由超时 > Controller 超时 > 全局超时 > 无超时（默认 0）
```

| 配置层级 | 选项 | 默认值 | 生效规则 |
| --- | --- | --- | --- |
| **路由级** | `@Get(path, { timeout })` / `r.get(path, { timeout }, fn)` | 未配置（回退到 Controller 超时） | 最高优先级；传 `0` 仅禁用该路由超时 |
| **Controller 级** | `@Controller(prefix, { timeout })` / `defineController({ timeout }, ...)` | 未配置（回退到全局超时） | 作用于当前 Controller 下所有路由（支持沿基类继承，子类可覆盖）；传 `0` 禁用当前 Controller 超时 |
| **全局级** | `HttpModule.forRoot({ timeout })` | `0`（**无超时限制**） | 未配置时默认不施加超时；设为正数后对所有未单独覆盖的路由生效 |
| **SSE 路由** | `@Sse(path)` | `0`（不超时） | 流关闭或停机时自动触发 `ctx.abort()` |

## 全局超时

在 `HttpModule.forRoot({ timeout })` 中配置全局默认请求超时（单位：毫秒）。未配置时默认为 **`0`**（无超时时间）：

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { ReportsController } from "./reports.controller.ts";

export const AppModule = defineModule({
  name: "AppModule",
  imports: [
    HttpModule.forRoot({
      controllers: [ReportsController],
      timeout: 15_000, // 全局默认 15 秒；不配置或设 0 则无超时
    }),
  ],
  providers: [ReportsController],
});
```

## Controller 超时与单路由覆盖

在 `@Controller(...)` 或 `defineController(...)` 中传入 `timeout` 即可为该控制器下的全部路由统一设置超时；单路由通过 `timeout` 覆盖或传 `0` 豁免：

```ts
import { Controller, defineController, Get, Sse, SseStream, type RouteContext } from "@sunxjs/http";

// Controller 级超时：作用于当前控制器下所有未单独设置 timeout 的路由（优先级高于全局）
@Controller("/reports", { timeout: 10_000 })
export class ReportsController {
  // 继承 Controller 超时（10s）
  @Get("/summary")
  summary() {
    return { ok: true };
  }

  // 路由级覆盖：收紧为 2s（路由 > Controller > 全局）
  @Get("/fast", { timeout: 2_000 })
  async fast(ctx: RouteContext) {
    const res = await fetch("https://analytics.internal/fast", { signal: ctx.signal });
    return await res.json();
  }

  // 路由级覆盖：放宽为 60s
  @Get("/export", { timeout: 60_000 })
  async exportData(ctx: RouteContext) {
    const res = await fetch("https://analytics.internal/export", { signal: ctx.signal });
    return await res.text();
  }

  // 路由级 timeout: 0 禁用该路由的超时限制
  @Get("/long-poll", { timeout: 0 })
  async longPoll(ctx: RouteContext) {
    const res = await fetch("https://events.internal/poll", { signal: ctx.signal });
    return await res.json();
  }

  // @Sse() 默认不施加短请求超时
  @Sse("/stream")
  stream() {
    const sse = new SseStream();
    sse.send({ data: "connected" });
    return sse;
  }
}

// 函数式控制器同样支持 Controller 级 timeout 与单路由覆盖
export const webhooksController = defineController(
  { prefix: "/webhooks", timeout: 5_000 },
  (r) => {
    r.post("/fast", () => ({ ok: true })); // 继承 5s
    r.post("/heavy", { timeout: 30_000 }, () => ({ ok: true })); // 覆盖为 30s
  },
);
```

## 超时触发流程（`504`）

当请求达到超时上限时，服务器按以下顺序收尾：

1. 构造 `new HttpError(504, "Request timed out")`。
2. 调用 `ctx.abort(err)`，同步通知所有读取了 `ctx.signal` 或注册了 `ctx.onAbort()` 的下游逻辑。
3. 经由当前应用的 `ErrorFilter` 返回 HTTP **`504`**（未自定义过滤器时返回标准 JSON 错误响应）。
4. 当迟到的处理器 Promise 最终完成后，释放其占用的时间轮槽位并处置尚未释放的请求作用域（`ctx.dispose()`）。

:::warning 超时不会强杀未监听 `signal` 的 I/O

返回 `504` 后，如果路由处理器没有把 `ctx.signal` 传给 `fetch()` 或数据库驱动，底层 I/O 仍会继续跑完直到自然结束。请始终将 `ctx.signal` 透传给可取消的下游调用；对于单次子调用，也可以使用标准 Web API `AbortSignal.timeout(ms)` 设置更紧的内部预算：

```ts
const res = await fetch("https://inventory.internal/stock", {
  signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(800)]),
});
```

:::

## 后台任务超时对照

除了 HTTP 请求外，定时调度与队列同样支持独立的毫秒超时配置：

| 模块 | 配置方式 | 超时行为 |
| --- | --- | --- |
| `@sunxjs/schedule` | `@Interval(60_000, { id: "digest.sync", timeout: 5_000 })` | 到期中止 `context.signal` 并记录超时事件（详见 [定时调度](/infra/schedule)） |
| `@sunxjs/queue` | 入队或处理器 `timeout` 配置 | 到期中止 `job.signal`，并在任务结束后释放 `job.scope`（详见 [任务队列](/infra/queue)） |

## 下一步

- 了解 `ctx.signal`、`ctx.onAbort()`、`APPLICATION_LIFECYCLE` 与信号组合：[请求取消](/web/cancellation)
- 自定义 `504` 错误响应格式：[异常过滤器](/web/exception-filters)
