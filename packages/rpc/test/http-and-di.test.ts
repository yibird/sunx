import { describe, expect, test } from "bun:test";
import { createApp, defineModule, Injectable, type Disposable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { defineProcedure, defineRpcRouter, RpcMiddleware, RpcModule, RpcServer } from "../index.ts";
import { ConnectMiddleware, ConnectModule, defineConnectService } from "../src/connect/index.ts";
import { createTestRpcClient } from "../src/testing/contracts.ts";

describe("@sunxjs/rpc integration with @sunxjs/core DI & @sunxjs/http", () => {
  test("coexists with REST @Controller, shared CORS middleware, scoped DI disposal, and Connect on one HttpApp", async () => {
    let disposedCount = 0;

    @Injectable()
    class RequestUnitOfWork implements Disposable {
      readonly txId = `tx-${Math.random().toString(36).slice(2, 8)}`;
      dispose() {
        disposedCount++;
      }
    }

    @Injectable()
    class GreetingDomainService {
      greet(who: string) {
        return `Welcome, ${who}!`;
      }
    }

    @Injectable()
    @Controller("/api")
    class HealthController {
      @Get("/ping")
      ping() {
        return { rest: true };
      }
    }

    const domainModule = defineModule({
      name: "DomainModule",
      providers: [
        GreetingDomainService,
        { provide: RequestUnitOfWork, useClass: RequestUnitOfWork, scope: "scoped" },
        HealthController,
      ],
      exports: [GreetingDomainService, RequestUnitOfWork],
    });

    const appRouter = defineRpcRouter({
      greeting: defineRpcRouter({
        say: defineProcedure
          .input((v) => v as { who: string })
          .query(async ({ input, ctx }) => {
            const uow = await ctx.scope.resolve(RequestUnitOfWork);
            const svc = await ctx.scope.resolve(GreetingDomainService);
            return { message: svc.greet(input.who), txId: uow.txId };
          }),
        stream: defineProcedure.stream(async function* ({ ctx }) {
          const uow = await ctx.scope.resolve(RequestUnitOfWork);
          yield { step: 1, txId: uow.txId };
          yield { step: 2, txId: uow.txId };
        }),
      }),
    });

    const rpcModule = RpcModule.forRootAsync({
      imports: [domainModule],
      inject: [GreetingDomainService],
      useFactory: () => ({
        prefix: "/rpc",
        router: appRouter,
      }),
    });

    const connectModule = ConnectModule.forRootAsync({
      imports: [domainModule],
      inject: [GreetingDomainService],
      useFactory: (svc: GreetingDomainService) => ({
        services: [
          defineConnectService({
            typeName: "acme.hello.v1.HelloService",
            methods: {
              Hello: {
                kind: "unary",
                handler: (req: { name: string }) => ({ reply: svc.greet(req.name) }),
              },
            },
          }),
        ],
      }),
    });

    const rootModule = defineModule({
      name: "Root",
      imports: [
        domainModule,
        rpcModule,
        connectModule,
        HttpModule.forRoot({
          imports: [rpcModule, connectModule],
          middleware: [cors({ origin: "https://app.sunx.dev" }), RpcMiddleware, ConnectMiddleware],
          server: { hostname: "127.0.0.1", port: 0 },
        }),
      ],
    });

    const app = await HttpFactory.create(rootModule);
    const rpcServer = app.get(RpcServer);
    try {
      // 1. Standard REST controller works identically
      const restRes = await app.inject(
        new Request("http://sunx.test/api/ping", {
          headers: { origin: "https://app.sunx.dev" },
        }),
      );
      expect(restRes.status).toBe(200);
      expect(restRes.headers.get("access-control-allow-origin")).toBe("https://app.sunx.dev");
      expect(await restRes.json()).toEqual({ rest: true });

      // 2. TypeScript RPC works through app.inject() AND gets CORS headers + scoped DI disposal
      const client = createTestRpcClient<typeof appRouter>(app, {
        headers: { origin: "https://app.sunx.dev" },
      });
      const rpcResult = await client.greeting.say.query({ who: "Sunx" });
      expect(rpcResult.message).toBe("Welcome, Sunx!");
      expect(rpcResult.txId.startsWith("tx-")).toBe(true);
      expect(disposedCount).toBe(1);

      // 3. Streaming RPC keeps scoped DI alive across chunks, then disposes cleanly
      const streamChunks: Array<{ step: number; txId: string }> = [];
      for await (const c of client.greeting.stream.stream()) {
        streamChunks.push(c);
      }
      expect(streamChunks).toHaveLength(2);
      expect(streamChunks[0]!.txId).toBe(streamChunks[1]!.txId);
      expect(disposedCount).toBe(2);

      // 4. Connect RPC works on the EXACT same app + CORS middleware
      const connectRes = await app.inject(
        new Request("http://sunx.test/acme.hello.v1.HelloService/Hello", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.sunx.dev",
          },
          body: JSON.stringify({ name: "Connect" }),
        }),
      );
      expect(connectRes.status).toBe(200);
      expect(connectRes.headers.get("access-control-allow-origin")).toBe("https://app.sunx.dev");
      expect(await connectRes.json()).toEqual({ reply: "Welcome, Connect!" });

      // 5. Direct server.fetch() zero-port invocation (identical to Bun.serve fetch fallback)
      const fetchClient = createTestRpcClient<typeof appRouter>(
        { fetch: (req) => Promise.resolve(app.server.fetch(req)) },
        { baseUrl: "http://sunx.test/rpc" },
      );
      const fetchRes = await fetchClient.greeting.say.query({ who: "DirectFetch" });
      expect(fetchRes.message).toBe("Welcome, DirectFetch!");
      expect(disposedCount).toBe(3);
    } finally {
      await app.close();
      expect(rpcServer.state).toBe("closed");
    }
  });

  test("supports sync RpcModule.forRoot() and ConnectModule.forRoot() with app.use()", async () => {
    const router = defineRpcRouter({
      math: defineRpcRouter({
        add: defineProcedure
          .input((v) => v as { a: number; b: number })
          .query(({ input }) => ({ sum: input.a + input.b })),
      }),
    });

    const rpcModule = RpcModule.forRoot({ prefix: "/rpc", router });
    const connectModule = ConnectModule.forRoot({
      services: [
        defineConnectService({
          typeName: "acme.math.v1.MathService",
          methods: {
            Add: {
              kind: "unary",
              handler: (req: { a: number; b: number }) => ({ sum: req.a + req.b }),
            },
          },
        }),
      ],
    });

    const app = await HttpFactory.create(
      defineModule({
        name: "SyncRoot",
        imports: [rpcModule, connectModule, HttpModule.forRoot()],
      }),
    );
    app.use(app.get(RpcMiddleware), app.get(ConnectMiddleware));

    try {
      const client = createTestRpcClient<typeof router>(app);
      expect(await client.math.add.query({ a: 20, b: 22 })).toEqual({ sum: 42 });

      const cRes = await app.inject(
        new Request("http://sunx.test/acme.math.v1.MathService/Add", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ a: 7, b: 8 }),
        }),
      );
      expect(cRes.status).toBe(200);
      expect(await cRes.json()).toEqual({ sum: 15 });
    } finally {
      await app.close();
    }
  });

  test("accepts path as a compatible alias of prefix and rejects conflicting prefix/path", async () => {
    const router = defineRpcRouter({
      ping: defineProcedure.query(() => ({ pong: true })),
    });
    const app = await HttpFactory.create(
      defineModule({
        name: "RpcPathAlias",
        imports: [
          RpcModule.forRoot({ router, path: "/api/rpc" }),
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        ],
      }),
      { logger: false },
    );
    try {
      const res = await app.inject({
        method: "GET",
        path: "/api/rpc/ping",
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ result: { pong: true } });
    } finally {
      await app.close();
    }

    const badApp = createApp(
      defineModule({
        name: "RpcConflict",
        imports: [RpcModule.forRoot({ router, prefix: "/rpc", path: "/api-rpc" })],
      }),
    );
    try {
      await expect(badApp.init()).rejects.toThrow(/conflicting "prefix"/);
    } finally {
      await badApp.close();
    }
  });
});
