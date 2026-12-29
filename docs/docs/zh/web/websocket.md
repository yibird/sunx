# WebSocket 端点（`@WebSocket`）

`@WebSocket(path)` 将一个普通 class Provider 声明为 WebSocket 端点。它与 `@Controller` 一样支持默认全应用自动发现与构造函数依赖注入，并在启动期与所有 HTTP 路由及其他 WebSocket 端点执行结构冲突检测，冲突时抛出 `HttpDefinitionError`。

> 旧名称 `@Gateway` 仍作为别名导出，行为完全一致，但已标记为弃用；新代码请使用 `@WebSocket`。
>
> 装饰器与运行时全局 `WebSocket` 类同名。若同一文件既声明服务端端点、又需要 `new WebSocket(...)` 连接客户端，请使用别名导入：`import { WebSocket as WebSocketEndpoint } from "@sunxjs/http"`。

每个连接拥有独立的 `SocketContext`：`data`（握手阶段透传的只读数据）、`state`、`signal` 与模块作用域。连接关闭后，框架中止 `ctx.signal` 并释放 `ctx.scope`。

## 声明与生命周期装饰器

每种事件在每个端点类内最多声明一次，且至少需要声明一个处理器：

| 装饰器 | 处理器签名 | 触发时机 |
| --- | --- | --- |
| `@OnUpgrade()` | `(ctx: UpgradeContext) => UpgradeResult` | HTTP 升级握手前；用于鉴权与上下文透传 |
| `@OnOpen()` | `(ctx: SocketContext) => void \| Promise<void>` | WebSocket 连接建立后 |
| `@OnMessage()` | `(ctx: SocketContext, data: string \| Uint8Array) => void \| Promise<void>` | 收到文本或二进制消息 |
| `@OnClose()` | `(ctx: SocketContext, code: number, reason: string) => void \| Promise<void>` | 连接关闭；异步处理器完成后才释放连接作用域 |
| `@OnPing()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | 收到客户端 Ping 控制帧 |
| `@OnPong()` | `(ctx: SocketContext, data: Uint8Array) => void \| Promise<void>` | 收到客户端 Pong 控制帧 |

## `@OnUpgrade` 握手鉴权与数据透传

`@OnUpgrade` 接收 `UpgradeContext`，包含 `request`、`gateway`、`path`、`headers`，以及按需解析的 `query`、`cookies` 与遵循 `trustedProxies` 的 `ip`。返回值决定是否允许升级，以及要透传到连接上的只读数据：

| 返回值 | 运行时行为 |
| --- | --- |
| `true` 或 `undefined` | 允许升级，`ctx.data` 为冻结的空对象 `{}` |
| `{ allow: true, data }` | 允许升级，`data` 浅拷贝并冻结后透传至 `SocketContext.data` |
| `false` 或 `{ allow: false }` | 拒绝升级，返回 `403 Forbidden` |
| `Response` 实例 | 直接返回该响应（例如 `401 Unauthorized` 并附带自定义头） |
| 抛出异常 | 记录 `event: "http.ws.upgradeRejected"`，返回 `500 Upgrade failed` |

## 完整示例：聊天室端点

```ts
import {
  WebSocket,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  createStateKey,
  type SocketContext,
  type UpgradeContext,
  type UpgradeResult,
} from "@sunxjs/http";

// 类型化连接级状态键
const JOINED_AT = createStateKey<number>("ws:joinedAt");
const CURRENT_ROOM = createStateKey<string>("ws:room");

@WebSocket("/ws/chat")
export class ChatGateway {
  constructor(private readonly auth: AuthService) {}

  @OnUpgrade()
  async upgrade(ctx: UpgradeContext): Promise<UpgradeResult<{ userId: string }>> {
    // 依次尝试 Authorization 头、查询参数与 Cookie
    const token =
      ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      ctx.query.get("token") ??
      ctx.cookies.get("session");

    const session = token ? await this.auth.verify(token) : null;
    if (!session) {
      return new Response("Unauthorized", { status: 401 });
    }

    // 通过 { allow: true, data } 把认证身份透传给后续所有 Socket 事件
    return {
      allow: true,
      data: {
        userId: session.userId,
        username: session.username,
        room: ctx.query.get("room") ?? "lobby",
      },
    };
  }

  @OnOpen()
  open(ctx: SocketContext) {
    const room = String(ctx.data.room);
    ctx.set(JOINED_AT, Date.now());
    ctx.set(CURRENT_ROOM, room);

    // 使用 Bun 原生 ServerWebSocket 的 Pub/Sub 订阅房间主题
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

    // 切换房间：退订旧主题并订阅新主题
    if (msg.action === "switch" && msg.room) {
      ctx.ws.unsubscribe(`room:${room}`);
      ctx.ws.subscribe(`room:${msg.room}`);
      ctx.set(CURRENT_ROOM, msg.room);
      return;
    }

    // 将消息广播给同一房间主题下的其他订阅者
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
    // 异步 @OnClose 执行期间 ctx.scope 与 ctx.signal 仍然有效；
    // 函数返回后框架自动中止 ctx.signal 并释放 ctx.scope
  }
}
```

## `SocketContext` Api

| 成员 | 类型 | 说明 |
| --- | --- | --- |
| `ctx.ws` | `ServerWebSocket<Data>` | 底层 Bun WebSocket 实例，提供 `subscribe` / `unsubscribe` / `publish` 等原生 Pub/Sub 能力 |
| `ctx.send(data)` | `(string \| Uint8Array \| ArrayBuffer) => void` | 向当前连接发送文本或二进制帧 |
| `ctx.close(code?, reason?)` | `(number?, string?) => void` | 主动关闭连接，默认关闭码 `1000` |
| `ctx.data` | `Readonly<Record<string, unknown>>` | `@OnUpgrade` 透传的只读冻结数据 |
| `ctx.state` | `ContextStateMap` | 连接级可变状态容器（懒创建，对 `StateKey<T>` 强类型校验，同时兼容普通 `symbol` 键） |
| `ctx.get(key)` | `<T>(key: StateKey<T>) => T \| undefined` | 按 `createStateKey<T>()` 读取类型化连接状态 |
| `ctx.has(key)` | `<T>(key: StateKey<T>) => boolean` | 判断指定状态键是否已写入 |
| `ctx.set(key, value)` | `<T>(key: StateKey<T>, value: NoInfer<T>) => void` | 写入类型化连接状态（首次写入时懒创建 `state`） |
| `ctx.delete(key)` | `<T>(key: StateKey<T>) => boolean` | 删除指定状态键，返回删除前是否存在 |
| `ctx.scope` | `ScopeContext` | 具备所属模块可见性的连接级 DI 作用域（`"custom"`），懒创建，`@OnClose` 完成后自动释放 |
| `ctx.signal` | `AbortSignal` | 连接销毁时中止的取消信号，可用于取消该连接发起的下游任务 |
| `ctx.gateway` | `string` | 端点类名 |
| `ctx.path` | `string` | 规范化挂载路径 |

## 从 HTTP 路由发布主题消息

`HttpModule` 默认导出 `HttpServer`，任何 HTTP Controller、队列消费者或定时任务都可注入它，向已订阅主题的 WebSocket 客户端推送消息：

```ts
import { Controller, HttpServer, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const announceSchema = defineRouteSchemas({
  params: z.object({ room: z.string().min(1) }),
  body: z.object({ text: z.string().min(1) }),
});

@Controller("/rooms")
export class RoomsController {
  // HttpServer 由 HttpModule 导出，可直接注入
  constructor(private readonly server: HttpServer) {}

  @Post("/:room/announce", announceSchema)
  announce(ctx: RouteContext<typeof announceSchema, "/:room/announce">) {
    // 返回实际发送的字节数；没有订阅者时为 0
    const bytesSent = this.server.publish(
      `room:${ctx.params.room}`,
      JSON.stringify({ type: "announcement", text: ctx.body.text }),
    );
    return { deliveredBytes: bytesSent };
  }
}
```

在应用顶层脚本或事件监听器中，可直接调用 `app.publish(topic, data, compress?)`；它透传至 `server.publish()`，服务器未监听时返回 `0`。

## 连接生命周期与优雅排空

应用进入 `draining` 状态时：

1. 新的 WebSocket 升级请求在 `@OnUpgrade` 执行前后各检查一次排空状态，处于排空期立即返回 `503`；
2. 所有活动连接以标准关闭码 `1001`（`"server shutting down"`）关闭，框架等待每个连接的异步 `@OnClose` 回调与其 `ctx.scope.dispose()` 完成；
3. 若超过 `shutdown.timeout`，框架强制终止残留连接、中止信号并抛出 `HttpShutdownTimeoutError`，确保进程不会因僵死连接无法退出。
