# Server-Sent Events（`@Sse`）

Server-Sent Events（SSE）是服务端到客户端的单向事件流。`@sunxjs/http` 通过 `@Sse` 声明 SSE 路由，并提供以下能力：

- 复用 HTTP 路由的中间件、输入校验（`params` / `query` / `headers`）与 `responseHeaders`；
- 自动豁免普通 HTTP 请求超时；
- 请求作用域延迟到流关闭时释放，避免长连接持有已完成的请求上下文；
- 应用排空时按统一顺序关闭所有活动流。

## 声明与返回值

`@Sse(path?, schemas?)` 声明一条 `GET` 路由，默认成功状态码固定为 `200`。处理器可返回以下三种值之一：

1. **`AsyncIterable<SseEvent>`（推荐）**：使用 `async *` 生成器，框架自动通过 `SseStream.from()` 转换；
2. **`SseStream`**：手动控制推送、心跳、注释帧与关闭回调；
3. **`Response`**：完全自定义响应，由调用方负责流格式。

## 流的所有权与错误

`SseStream` 和自动包装的异步迭代器会响应请求取消。普通 HTTP 路由如需把请求作用域保留至字节流结束，请显式返回 `new ManagedStream(source, init)`，其中 `source` 为 `ReadableStream<Uint8Array>`，`init` 为可选的 `ResponseInit`。它按需读取，在 EOF、取消或异常时回收资源。每次请求创建独立流；无端口测试也要读取或取消响应体。原生 `Response` 仍直返，流资源由调用方管理。

流开始后不能改写已发送的 HTTP 状态。框架记录 `http.stream.producerFailed`（生产失败）或 `http.stream.cleanupFailed`（取消清理失败），正常断开不计为生产错误。排空时会关闭托管流并在 `shutdown.timeout` 预算内等待清理；生成器应把 `ctx.signal` 传给可中止的下游操作。

## 方式一：异步生成器

生成器在每次 `yield` 时产生一个事件帧；客户端断开、流被主动关闭或服务器排空时，框架调用 `iterator.return()` 结束生成器。

```ts
import { Controller, Sse, defineRouteSchemas, type RouteContext, type SseEvent } from "@sunxjs/http";
import { z } from "zod";

const streamSchema = defineRouteSchemas({
  query: z.object({
    channel: z.string().default("general"),
  }),
});

@Controller("/events")
export class EventsController {
  @Sse("/feed", streamSchema)
  async *feed(ctx: RouteContext<typeof streamSchema>): AsyncIterable<SseEvent> {
    // 支持断线续传：浏览器 EventSource 重连时会自动携带 Last-Event-ID 请求头
    const lastId = Number(ctx.headers.get("last-event-id") ?? "0");
    let seq = Number.isFinite(lastId) ? lastId : 0;

    // ctx.signal 在客户端断开、请求超时或服务器排空时中止
    try {
      while (!ctx.signal.aborted) {
        seq += 1;
        yield {
          id: String(seq), // 事件 ID，供客户端断线续传
          event: "message", // 事件名，对应 EventSource.addEventListener
          retry: 3_000, // 建议客户端重连间隔（毫秒）
          data: { channel: ctx.query.channel, seq, ts: Date.now() },
        };
        await Bun.sleep(1_000);
      }
    } finally {
      // SseStream.from() 会可靠调用 iterator.return()，适合在此释放生成器持有的资源
      console.log(`SSE feed closed for channel=${ctx.query.channel}`);
    }
  }
}
```

## 方式二：手动管理 `SseStream`

订阅事件总线、Redis Pub/Sub 或需要自定义心跳间隔时，可直接构造 `SseStream`，或显式调用 `SseStream.from(iterable, options)`。

```ts
import { Controller, Sse, SseStream, type RouteContext } from "@sunxjs/http";

@Controller("/notifications")
export class NotificationsController {
  constructor(private readonly bus: NotificationBus) {}

  @Sse("/stream")
  stream(ctx: RouteContext): SseStream {
    // 默认每 15s 发送一次心跳注释帧；heartbeat: 0 关闭心跳
    const stream = new SseStream({ heartbeat: 15_000 });
    const resumeFrom = ctx.headers.get("last-event-id");

    // 重连时补发断线期间遗漏的事件
    if (resumeFrom) {
      for (const missed of this.bus.since(resumeFrom)) {
        stream.send({ id: missed.id, event: "notification", data: missed.payload });
      }
    }

    // 事件总线有新消息时推送到当前连接
    const unsubscribe = this.bus.subscribe((item) => {
      stream.send({ id: item.id, event: "notification", data: item.payload });
    });

    // 客户端断开、主动 close 或服务器排空时清理订阅，避免泄漏
    stream.onClose(() => {
      unsubscribe();
    });

    return stream;
  }
}
```

## 帧编码、心跳与背压

| 能力 | 行为说明 |
| --- | --- |
| **帧编码校验** | `id` 禁止 `\r` / `\n` / `\0`，`event` 禁止 `\r` / `\n`，`retry` 必须为非负整数；字符串 `data` 按 `\r\n` / `\r` / `\n` 拆分为多条 `data:`，其余值经 `JSON.stringify` 序列化 |
| **首帧探测** | 构造时立即发送一条空注释帧 `: \n\n`，帮助反向代理尽早确认流已建立 |
| **心跳** | 默认每 `15_000` ms 发送一次复用常量缓冲的注释帧；`heartbeat: 0` 关闭 |
| **背压** | `SseStream.from()` 在 `controller.desiredSize <= 0` 时暂停拉取下一条事件；采用单槽位取消机制，避免长连接高频 `Promise.race` 泄漏 |
| **取消传播** | 流关闭时立即解除背压并调用 `iterator.return()`，保证生成器 `finally` 块执行 |
| **`Last-Event-ID`** | 客户端重连时通过 `ctx.headers.get("last-event-id")` 读取；服务端可通过 `stream.lastEventId` 查询最近一次成功发送的事件 ID |
| **作用域释放** | `@Sse` 请求的 `ctx.scope` 不会在处理器返回时销毁，而是在 `stream.onClose` 触发后自动释放 |

## 生命周期与优雅排空

应用进入 `draining` 状态（收到 `SIGTERM`，或调用 `app.drain()` / `app.close()`）时：

1. 新的 SSE 请求返回 `503`；
2. 所有活动的 `SseStream` 先中止关联的请求 `ctx.signal`，再调用 `stream.close()`，触发用户 `onClose` 回调并释放延迟的请求作用域；
3. 若超过 `shutdown.timeout`，框架强制终止残留流并抛出 `HttpShutdownTimeoutError`。
