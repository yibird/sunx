---
title: Subscriptions (SSE / WS)
---

# Subscriptions (SSE & WebSocket)

`@sunxjs/graphql` supports two subscription transports on the same `/graphql` endpoint:

- **SSE (`graphql-sse` compatible)**: built-in with zero extra dependencies when the client sends `Accept: text/event-stream`;
- **WebSocket (`graphql-transport-ws`)**: powered by optional peer `graphql-ws` via `server.websocket()`.

## Using `PubSub` and `@Subscription()`

```ts
import { Injectable } from "@sunxjs/core";
import { Args, Mutation, PubSub, Subscription, Resolver } from "@sunxjs/graphql";
import { Cat } from "./cat.model";

type CatEvents = {
  catAdded: { catAdded: Cat };
};

@Injectable()
export class CatsService {
  // Bounded queue per subscriber (default 1024) protects memory from slow consumers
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

Async generators work directly as well:

```ts
@Subscription(() => Int)
async *countdown(): AsyncGenerator<number> {
  for (let i = 3; i > 0; i--) {
    yield i;
  }
}
```

## Wiring `graphql-ws` (Bun Native WebSocket)

```ts
import { GraphQLServer } from "@sunxjs/graphql";

const server = app.get(GraphQLServer);
const wsHandler = await server.websocket();

// Oversized frames close the socket with code 1009;
// closing the socket aborts all active subscriptions for that client.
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

Use `GraphQLModule.forRoot({ onWsConnect })` to authenticate `connection_init` payloads; returning `false` rejects the connection.
