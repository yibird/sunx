---
title: 订阅（SSE / WS）
---

# 订阅（SSE 与 WebSocket）

`@sunxjs/graphql` 在同一个 `/graphql` 端点上同时支持：

- **SSE 订阅（`graphql-sse` 兼容格式）**：客户端携带 `Accept: text/event-stream` 请求订阅操作即可零额外依赖工作；
- **WebSocket 订阅（`graphql-transport-ws` 协议）**：基于可选 peer `graphql-ws`，通过 `server.websocket()` 获取 Bun 原生 WebSocket 处理器。

## 使用 `PubSub` 与 `@Subscription()`

```ts
import { Injectable } from "@sunxjs/core";
import { Args, Mutation, PubSub, Subscription, Resolver } from "@sunxjs/graphql";
import { Cat } from "./cat.model";

type CatEvents = {
  catAdded: { catAdded: Cat };
};

@Injectable()
export class CatsService {
  // 有界队列（默认 1024），防止慢消费者拖垮内存
  readonly pubsub = new PubSub<CatEvents>({ maxQueueSize: 512 });

  add(cat: Cat) {
    this.pubsub.publish("catAdded", { catAdded: cat });
    return cat;
  }
}

@Injectable()
@Resolver(() => Cat)
export class CatsResolver {
  static inject = [CatsService] as const;
  constructor(private readonly cats: CatsService) {}

  @Subscription(() => Cat, {
    // 按订阅者参数过滤事件；支持 async
    filter: (payload: CatEvents["catAdded"], args: { name?: string }) =>
      !args.name || payload.catAdded.name.includes(args.name),
  })
  @Args("name", String, { nullable: true })
  catAdded() {
    return this.cats.pubsub.subscribe("catAdded");
  }

  @Mutation(() => Cat)
  @Args("name", String)
  createCat(name: string): Cat {
    return this.cats.add({ id: crypto.randomUUID(), name, age: 1, adoptedAt: new Date() });
  }
}
```

也支持直接返回 `async *generator()`：

```ts
@Subscription(() => Int)
async *countdown(): AsyncGenerator<number> {
  for (let i = 3; i > 0; i--) {
    yield i;
  }
}
```

## 接入 `graphql-ws`（Bun 原生 WebSocket）

```ts
import { GraphQLServer } from "@sunxjs/graphql";

const server = app.get(GraphQLServer);
const wsHandler = await server.websocket();

// 挂载到 Bun.serve 的 websocket handler 中
// 超出 maxBodySize 的消息会以状态码 1009 关闭连接
// 连接断开时自动 abort 该连接上所有活跃订阅
Bun.serve({
  port: 3000,
  fetch(req, bunServer) {
    if (new URL(req.url).pathname === "/graphql" && req.headers.get("upgrade") === "websocket") {
      return bunServer.upgrade(req, { data: { request: req } })
        ? undefined
        : new Response("Upgrade failed", { status: 400 });
    }
    return server.handle(req);
  },
  websocket: {
    open: (ws) => wsHandler.open(ws),
    message: (ws, msg) => wsHandler.message(ws, msg),
    close: (ws, code, reason) => wsHandler.close(ws, code, reason),
  },
});
```

可在 `GraphQLModule.forRoot({ onWsConnect })` 中对 `connection_init` 参数执行鉴权；若返回 `false` 将拒绝连接。
