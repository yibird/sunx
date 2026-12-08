# SSE 与 WebSocket

`@sunx/http` 原生支持两种长连接实时通信模式：面向服务端单向流式推送的 **Server-Sent Events (`@Sse`)**，以及基于 Bun 原生引擎的双向 **WebSocket Gateway (`@Gateway`)**。两者均自动豁免普通 HTTP 请求超时，并深度集成到请求/连接级 DI 作用域与优雅停机排空流程中。

## Server-Sent Events（`@Sse`）

`@Sse(path?, schemas?)` 声明一条 `GET` SSE 路由，默认成功状态码固定为 `200`，支持与其他 HTTP 路由完全一致的中间件、输入校验（`params` / `query` / `headers`）和 `responseHeaders`。

处理器可以返回以下三种值之一：
1. **`AsyncIterable<SseEvent>`（推荐）**：直接写 `async *` 生成器，框架自动使用 `SseStream.from()` 包装；
2. **`SseStream`**：手动控制推送、注释帧与生命周期回调；
3. **`Response`**：完全自定义响应。

### 方式一：异步生成器（`AsyncIterable<SseEvent>`）

```ts
import { Controller, Sse, defineRouteSchemas, type Input, type SseEvent } from "@sunx/http";
import { z } from "zod";

const streamSchema = defineRouteSchemas({
  query: z.object({
    channel: z.string().default("general"),
  }),
});

@Controller("/events")
export class EventsController {
  @Sse("/feed", streamSchema)
  async *feed(input: Input<typeof streamSchema>): AsyncIterable<SseEvent> {
    // 支持断线续传：读取客户端重连自动携带的 Last-Event-ID 请求头
    const lastId = Number(input.headers.get("last-event-id") ?? "0");
    let seq = Number.isFinite(lastId) ? lastId : 0;

    try {
      while (!input.signal.aborted) {
        seq += 1;
        yield {
          id: String(seq),
          event: "message",
          retry: 3_000,
          data: { channel: input.query.channel, seq, ts: Date.now() },
        };
        await Bun.sleep(1_000);
      }
    } finally {
      // 客户端断开、主动关闭或服务器排空时，SseStream.from() 会可靠调用 iterator.return()
      console.log(`SSE feed closed for channel=${input.query.channel}`);
    }
  }
}
```

### 方式二：手动控制 `SseStream` 与 `SseStream.from()`

当需要订阅外部事件总线、Redis Pub/Sub 或精细控制心跳频率时，可直接构造 `SseStream` 或显式调用 `SseStream.from(iterable, options)`：

```ts
import { Controller, Sse, SseStream, type Input } from "@sunx/http";

@Controller("/notifications")
export class NotificationsController {
  constructor(private readonly bus: NotificationBus) {}

  @Sse("/stream")
  stream(input: Input): SseStream {
    const stream = new SseStream({ heartbeatMs: 15_000 });
    const resumeFrom = input.headers.get("last-event-id");

    // 补发断线期间遗漏的事件
    if (resumeFrom) {
      for (const missed of this.bus.since(resumeFrom)) {
        stream.send({ id: missed.id, event: "notification", data: missed.payload });
      }
    }

    const unsubscribe = this.bus.subscribe((item) => {
      stream.send({ id: item.id, event: "notification", data: item.payload });
    });

    // 流关闭（客户端断开 / 主动 close / 服务器 drain）时同步清理订阅
    stream.onClose(() => {
      unsubscribe();
    });

    return stream;
  }
}
```

### `SseStream` 行为与背压机制

| 能力 | 行为说明 |
| --- | --- |
| **标准帧编码** | 严格校验 `id`（禁含 `\r`/`\n`/`\0`）、`event`（禁含 `\r`/`\n`）与非负整数 `retry`；`data` 为字符串时按 `\r\n`/`\r`/`\n` 自动分行写多条 `data:`，其余值经 `JSON.stringify` 序列化 |
| **首帧探测与心跳** | 构造时立即发送一条空注释帧 `: \n\n`，帮助反向代理尽早确认流已建立；默认每 `15_000ms` 发送一次复用常量缓冲的心跳注释帧，`heartbeatMs: 0` 关闭 |
| **背压与零泄漏取消** | `SseStream.from()` 在 `controller.desiredSize <= 0` 时暂停拉取下一条事件；采用单槽位取消机制避免长连接高频 `Promise.race` 泄漏，断开时立即解除背压并调用 `iterator.return()` |
| **`Last-Event-ID`** | 客户端 `EventSource` 重连时通过 `input.headers.get("last-event-id")` 读取；服务端可通过 `stream.lastEventId` 查看最近一次成功发送的事件 ID |
| **延迟作用域释放** | `@Sse` 请求的 `input.scope` 不会在处理器返回时销毁，而是延迟到 `stream.onClose` 触发后自动释放 |

## WebSocket Gateway（`@Gateway`）

`@Gateway(path)` 将一个普通 class Provider 声明为 WebSocket 端点，与 `@Controller` 同样支持默认全应用自动发现与构造函数依赖注入。Gateway 路径会在启动期与所有 HTTP 路由和其他 Gateway 执行结构冲突检测，冲突时抛出 `HttpDefinitionError`。

### 生命周期装饰器

每个 Gateway 内每种事件最多声明一次，至少需声明一个处理器：

| 装饰器 | 处理器签名 | 说明 |
| --- | --- | --- |
| `@OnUpgrade()` | `(ctx: UpgradeContext) => UpgradeResult` | HTTP 升级握手前的鉴权与上下文透传钩子 |
| `@OnOpen()` | `(ctx: SocketContext) => void \| Promise<void>` | WebSocket 连接建立完成后触发 |
| `@OnMessage()` | `(ctx: SocketContext, data: string \| Uint8Array) => void \| Promise<void>` | 收到文本（`string`）或二进制（`Uint8Array`）消息时触发 |
| `@OnClose()` | `(ctx: SocketContext, code: number, reason: string) => void \| Promise<void>` | 连接关闭时触发；支持异步，完成后才释放连接作用域 |
| `@OnPing()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | 收到客户端 Ping 控制帧 |
| `@OnPong()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | 收到客户端 Pong 控制帧 |

### `@OnUpgrade` 鉴权与 `SocketContext.data` 透传

`@OnUpgrade` 接收 `UpgradeContext`（包含 `request`、`gateway`、`path`、`headers`，以及懒解析的 `query`、`cookies` 与遵循 `trustedProxies` 的 `ip`），其返回值决定是否允许升级以及要透传到连接上的只读认证数据：

| `@OnUpgrade` 返回值 | 运行时行为 |
| --- | --- |
| `true` 或 `undefined` | 允许升级，`ctx.data` 为冻结空对象 `{}` |
| `{ allow: true, data: { ... } }` | 允许升级，将 `data` 浅拷贝冻结后透传至 `SocketContext.data` |
| `false` 或 `{ allow: false }` | 拒绝升级，返回 `403 Forbidden` |
| `Response` 实例 | 直接返回该响应（如 `401 Unauthorized` 附带自定义头） |
| 抛出异常 | 记录 `event: "http.ws.upgradeRejected"` 并返回 `500 Upgrade failed` |

### 完整聊天室 Gateway 示例

```ts
import {
  Gateway,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  createStateKey,
  type SocketContext,
  type UpgradeContext,
  type UpgradeResult,
} from "@sunx/http";

const JOINED_AT = createStateKey<number>("ws:joinedAt");
const CURRENT_ROOM = createStateKey<string>("ws:room");

@Gateway("/ws/chat")
export class ChatGateway {
  constructor(private readonly auth: AuthService) {}

  @OnUpgrade()
  async upgrade(ctx: UpgradeContext): Promise<UpgradeResult<{ userId: string }>> {
    const token =
      ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      ctx.query.get("token") ??
      ctx.cookies.get("session");

    const session = token ? await this.auth.verify(token) : null;
    if (!session) {
      return new Response("Unauthorized", { status: 401 });
    }

    // 通过 { allow: true, data } 将认证身份透传给后续所有 Socket 事件
    return {
      allow: true,
      data: {
        userId: session.userId,
        username: session.username,
        room: url.searchParams.get("room") ?? "lobby",
      },
    };
  }

  @OnOpen()
  open(ctx: SocketContext) {
    const room = String(ctx.data.room);
    ctx.set(JOINED_AT, Date.now());
    ctx.set(CURRENT_ROOM, room);

    // 使用底层 Bun ServerWebSocket 原生 Pub/Sub 订阅主题
    ctx.ws.subscribe(`room:${room}`);
    ctx.send(JSON.stringify({ type: "welcome", room, user: ctx.data.username }));
    ctx.ws.publish(
      `room:${room}`,
      JSON.stringify({ type: "joined", user: ctx.data.username }),
    );
  }

  @OnMessage()
  async message(ctx: SocketContext, payload: string | Uint8Array) {
    if (typeof payload !== "string") return;

    const room = ctx.get(CURRENT_ROOM) ?? "lobby";
    const msg = JSON.parse(payload) as { action?: string; room?: string; text?: string };

    if (msg.action === "switch" && msg.room) {
      ctx.ws.unsubscribe(`room:${room}`);
      ctx.ws.subscribe(`room:${msg.room}`);
      ctx.set(CURRENT_ROOM, msg.room);
      return;
    }

    // 广播给同一 room 主题下的其他订阅者
    ctx.ws.publish(
      `room:${room}`,
      JSON.stringify({
        type: "chat",
        from: ctx.data.username,
        text: msg.text ?? "",
      }),
    );
  }

  @OnClose()
  async close(ctx: SocketContext, code: number, reason: string) {
    const room = ctx.get(CURRENT_ROOM);
    if (room) {
      ctx.ws.unsubscribe(`room:${room}`);
      ctx.ws.publish(
        `room:${room}`,
        JSON.stringify({ type: "left", user: ctx.data.username, code, reason }),
      );
    }
    // 异步 @OnClose 执行期间 ctx.scope 与 ctx.signal 仍有效；
    // 函数结束后框架会自动中止 ctx.signal 并释放 ctx.scope
  }
}
```

### `SocketContext` 完整能力清单

每个 WebSocket 连接独立持有一个 `SocketContext`：

| 成员 | 类型 | 说明 |
| --- | --- | --- |
| `ctx.ws` | `ServerWebSocket<Data>` | 底层 Bun 原生 WebSocket 实例，提供 `ctx.ws.subscribe(topic)`、`ctx.ws.unsubscribe(topic)`、`ctx.ws.publish(topic, data)` 等原生 Pub/Sub 能力 |
| `ctx.send(data)` | `(string \| Uint8Array \| ArrayBuffer) => void` | 向当前连接发送文本或二进制帧 |
| `ctx.close(code?, reason?)` | `(number?, string?) => void` | 主动关闭连接（默认关闭码 `1000`） |
| `ctx.data` | `Readonly<Record<string, unknown>>` | `@OnUpgrade` 通过 `{ allow: true, data }` 透传的只读冻结数据 |
| `ctx.state` / `ctx.get(key)` / `ctx.set(key, val)` | `Map<symbol, unknown>` / 类型化读写 | 连接级可变状态，复用 `createStateKey<T>()`，按需懒创建 |
| `ctx.scope` | `ScopeContext` | 具备所属模块可见性的连接级 DI 作用域（`"custom"`），按需懒创建，在 `@OnClose` 完成后自动释放 |
| `ctx.signal` | `AbortSignal` | 连接关闭并销毁时中止的取消信号，适合取消该连接发起的下游异步任务 |
| `ctx.gateway` / `ctx.path` | `string` | 所属 Gateway 名称与归一化挂载路径 |

## 从 HTTP 路由向 WebSocket 主题广播

借助 Bun 原生主题订阅表，你可以在任何 HTTP Controller、队列消费者或定时任务中注入 `HttpServer`（或在入口通过 `app.publish()`）向已订阅特定 topic 的 WebSocket 客户端实时推送消息：

```ts
import { Controller, HttpServer, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { z } from "zod";

const announceSchema = defineRouteSchemas({
  params: z.object({ room: z.string().min(1) }),
  body: z.object({ text: z.string().min(1) }),
});

@Controller("/rooms")
export class RoomsController {
  // HttpModule 默认导出 HttpServer，可直接注入
  constructor(private readonly server: HttpServer) {}

  @Post("/:room/announce", announceSchema)
  announce(input: Input<typeof announceSchema, "/:room/announce">) {
    const bytesSent = this.server.publish(
      `room:${input.params.room}`,
      JSON.stringify({ type: "announcement", text: input.body.text }),
    );
    return { deliveredBytes: bytesSent };
  }
}
```

在应用顶层脚本或事件监听器中，也可直接调用 `app.publish(topic, data, compress?)`（底层透传 `server.publish()`，服务器未监听时返回 `0`）。

## SSE 与 WebSocket 的优雅排空

当服务进入 `draining` 状态（收到 `SIGTERM` 或调用 `app.drain()` / `app.close()`）时：

1. **拒绝新连接与新流**：新的 HTTP/SSE 请求返回 `503`，新的 WebSocket 升级请求在 `@OnUpgrade` 执行**前后**双重检查排空态，处于排空期立即返回 `503`。
2. **等待在途普通 HTTP 请求完成后关闭长连接**：
   - 所有活跃 `SseStream`：先中止关联的 `ctx.signal`，再调用 `stream.close()` 触发用户 `onClose` 与延迟请求作用域释放；
   - 所有活跃 WebSocket 连接：以标准关闭码 `1001`（`"server shutting down"`）关闭连接，并等待每个连接的异步 `@OnClose` 回调及其 `ctx.scope.dispose()` 全部落定。
3. **超时强收兜底**：若超过 `shutdown.timeout`，框架强制终止残留连接、中止信号并抛出 `HttpShutdownTimeoutError`，确保进程不会因僵死长连接无法退出。
