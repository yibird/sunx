import { describe, expect, it } from "bun:test";
import { createApp, Injectable, Module } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";
import {
  Args,
  GraphQLMiddleware,
  GraphQLModule,
  GraphQLServer,
  Int,
  Mutation,
  PubSub,
  Query,
  Subscription,
  Resolver,
} from "../index.ts";

type Events = {
  tick: { tick: number };
};

describe("GraphQL HTTP transport, GraphiQL, SSE & graphql-ws subscriptions", () => {
  it("handles POST, GET, OPTIONS, content negotiation, 415/413/405, batched body rejection, and GraphiQL CSP", async () => {
    const pubsub = new PubSub<Events>();

    @Injectable()
    @Resolver()
    class DemoResolver {
      @Query(String)
      hello(): string {
        return "world";
      }

      @Mutation(String)
      @Args("msg", String)
      echo(msg: string): string {
        return msg;
      }

      @Subscription(() => Int, {
        filter: (payload: Events["tick"], args: { min?: number }) =>
          payload.tick >= (args.min ?? 0),
      })
      @Args("min", () => Int, { nullable: true })
      tick() {
        return pubsub.subscribe("tick");
      }
    }

    @Module({
      imports: [
        GraphQLModule.forRoot({
          path: "/graphql",
          maxBodySize: 128,
          graphiql: { title: "Test IDE" },
        }),
        HttpModule.forRoot({
          middleware: [GraphQLMiddleware],
        }),
      ],
      providers: [DemoResolver],
    })
    class AppModule {}

    const http = await HttpFactory.create(AppModule);
    try {
      // OPTIONS -> 204
      const optRes = await http.inject({ path: "/graphql", method: "OPTIONS" });
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get("allow")).toContain("POST");

      // POST JSON query -> 200
      const postRes = await http.inject({
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ hello }" }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ data: { hello: "world" } });

      // GET query -> 200
      const getRes = await http.inject("/graphql?query=%7Bhello%7D");
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ data: { hello: "world" } });

      // GET mutation -> 405 Allow: POST
      const getMut = await http.inject(
        `/graphql?query=${encodeURIComponent('mutation { echo(msg: "hi") }')}`,
      );
      expect(getMut.status).toBe(405);
      expect(getMut.headers.get("allow")).toBe("POST");

      // Unsupported Media Type -> 415
      const badCt = await http.inject({
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{ hello }",
      });
      expect(badCt.status).toBe(415);

      // Oversized body -> 413
      const bigBody = await http.inject({
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `{ hello }`, variables: { pad: "x".repeat(200) } }),
      });
      expect(bigBody.status).toBe(413);

      // Batched array body -> 400
      const batched = await http.inject({
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ query: "{ hello }" }]),
      });
      expect(batched.status).toBe(400);

      // application/graphql-response+json negotiation returns 400 on validation error
      const negotiated = await http.inject({
        path: "/graphql",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/graphql-response+json",
        },
        body: JSON.stringify({ query: "{ missingField }" }),
      });
      expect(negotiated.status).toBe(400);
      expect(negotiated.headers.get("content-type")).toContain("application/graphql-response+json");

      // Browser GET serves GraphiQL with strict CSP
      const ide = await http.inject({
        path: "/graphql",
        headers: { accept: "text/html" },
      });
      expect(ide.status).toBe(200);
      expect(ide.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(await ide.text()).toContain("Test IDE");

      // SSE subscription (graphql-sse format) with filter
      const abort = new AbortController();
      const server = http.get(GraphQLServer);
      const ssePromise = server.handle(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify({ query: "subscription { tick(min: 5) }" }),
          signal: abort.signal,
        }),
      );
      const sseRes = await ssePromise;
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      await Bun.sleep(10);
      pubsub.publish("tick", { tick: 2 }); // filtered out
      pubsub.publish("tick", { tick: 7 }); // delivered
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      expect(text).toContain("event: next");
      expect(text).toContain('"tick":7');
      abort.abort();
      reader.releaseLock();
      pubsub.close();
    } finally {
      await http.close();
    }
  });

  it("serves graphql-ws (graphql-transport-ws) protocol messages and enforces maxBodySize (1009)", async () => {
    const pubsub = new PubSub<Events>();

    @Injectable()
    @Resolver()
    class WsResolver {
      @Query(String)
      ping(): string {
        return "pong";
      }

      @Subscription(() => Int)
      async *countdown(): AsyncGenerator<number> {
        yield 3;
        yield 2;
      }
    }

    @Module({
      imports: [GraphQLModule.forRoot({ maxBodySize: 256 })],
      providers: [WsResolver],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    try {
      await app.init();
      const server = app.get(GraphQLServer);
      const wsHandler = await server.websocket();
      expect(wsHandler.protocol).toBe("graphql-transport-ws");

      const sent: Array<Record<string, unknown>> = [];
      let closeCode: number | undefined;
      const ws = {
        send: (data: string | Uint8Array) => {
          sent.push(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)));
        },
        close: (code?: number) => {
          closeCode = code;
        },
        data: { request: new Request("http://localhost/graphql") },
      };

      wsHandler.open(ws);
      await wsHandler.message(ws, JSON.stringify({ type: "connection_init" }));
      await wsHandler.message(
        ws,
        JSON.stringify({
          id: "sub-1",
          type: "subscribe",
          payload: { query: "subscription { countdown }" },
        }),
      );
      await Bun.sleep(20);

      expect(sent.some((m) => m.type === "connection_ack")).toBe(true);
      const nexts = sent.filter((m) => m.type === "next").map((m) => m.payload);
      expect(nexts).toEqual([{ data: { countdown: 3 } }, { data: { countdown: 2 } }]);
      expect(sent.some((m) => m.type === "complete")).toBe(true);

      // Oversized WS frame closes socket with 1009
      await wsHandler.message(ws, "x".repeat(300));
      expect(closeCode).toBe(1009);
      await wsHandler.close(ws);
      pubsub.close();
    } finally {
      await app.close();
    }
  });

  it("exposes pathPrefix on GraphQLMiddleware so sibling REST routes skip GraphQL middleware on hot path", async () => {
    @Injectable()
    @Resolver()
    class PingResolver {
      @Query(String)
      ping(): string {
        return "pong";
      }
    }

    @Injectable()
    @Controller("/healthz")
    class HealthController {
      @Get("/")
      check() {
        return { ok: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        GraphQLModule.forRoot({ path: "/graphql" }),
      ],
      providers: [PingResolver, HealthController],
    })
    class CoHostedApp {}

    const app = await HttpFactory.create(CoHostedApp, { logger: false });
    try {
      await app.bootstrap();
      const mw = app.get(GraphQLMiddleware);
      const server = app.get(GraphQLServer);
      expect(mw.pathPrefix).toBe("/graphql");
      expect(server.middleware().pathPrefix).toBe("/graphql");

      // /healthz must compile with 0 middleware (GraphQLMiddleware excluded by pathPrefix)
      const healthRoute = app.server.inspectRoutes().find((r) => r.path === "/healthz");
      expect(healthRoute).toBeDefined();
      expect(healthRoute!.middlewareCount).toBe(0);

      // REST and GraphQL both work cleanly
      expect(await (await app.inject("/healthz")).json()).toEqual({ ok: true });
      const gqlRes = await app.inject({
        method: "POST",
        path: "/graphql",
        json: { query: "{ ping }" },
      });
      expect(gqlRes.status).toBe(200);
      expect(await gqlRes.json()).toEqual({ data: { ping: "pong" } });
    } finally {
      await app.close();
    }
  });
});
