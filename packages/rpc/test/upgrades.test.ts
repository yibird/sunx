import { describe, expect, test } from "bun:test";
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";
import {
  createRpcServer,
  defineProcedure,
  defineRpcRouter,
  RpcConfigurationError,
  RpcMiddleware,
  RpcModule,
  RpcServer,
  type RpcObserver,
} from "../index.ts";
import { ConnectMiddleware, ConnectModule, defineConnectService } from "../src/connect/index.ts";

const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

describe("@sunxjs/rpc Stage 1 upgrades", () => {
  test("validates global and autoMount booleans and sets DynamicModule.global", () => {
    const router = defineRpcRouter({
      ping: defineProcedure.query(() => "pong"),
    });
    const service = defineConnectService({
      typeName: "acme.ping.v1.PingService",
      methods: { Ping: { kind: "unary", handler: () => ({ ok: true }) } },
    });

    expect(RpcModule.forRoot({ router }).global).toBeUndefined();
    expect(RpcModule.forRoot({ router, global: true }).global).toBe(true);
    expect(RpcModule.forRootAsync({ global: true, useFactory: () => ({ router }) }).global).toBe(
      true,
    );
    expect(ConnectModule.forRoot({ services: [service] }).global).toBeUndefined();
    expect(ConnectModule.forRoot({ services: [service], global: true }).global).toBe(true);
    expect(
      ConnectModule.forRootAsync({ global: true, useFactory: () => ({ services: [service] }) })
        .global,
    ).toBe(true);

    expect(() => RpcModule.forRoot({ router, global: "yes" as any })).toThrow(
      RpcConfigurationError,
    );
    expect(() => RpcModule.forRoot({ router, autoMount: "no" as any })).toThrow(
      RpcConfigurationError,
    );
    expect(() =>
      RpcModule.forRootAsync({ autoMount: 1 as any, useFactory: () => ({ router }) }),
    ).toThrow(RpcConfigurationError);
    expect(() => ConnectModule.forRoot({ services: [service], global: 1 as any })).toThrow(
      RpcConfigurationError,
    );
    expect(() => ConnectModule.forRoot({ services: [service], autoMount: "off" as any })).toThrow(
      RpcConfigurationError,
    );
    expect(() => createRpcServer({ router, autoMount: 0 as any })).toThrow(RpcConfigurationError);
  });

  test("auto-mounts RpcMiddleware and ConnectMiddleware by default and respects autoMount: false", async () => {
    const router = defineRpcRouter({
      hello: defineProcedure.query(() => ({ from: "rpc" })),
    });
    const service = defineConnectService({
      typeName: "acme.auto.v1.AutoService",
      methods: { Say: { kind: "unary", handler: () => ({ from: "connect" }) } },
    });

    const classMeta = Object.getOwnPropertyDescriptor(RpcMiddleware, AUTO_MIDDLEWARE)?.value;
    expect(classMeta).toEqual({ enabled: true, order: 200 });
    const connectClassMeta = Object.getOwnPropertyDescriptor(
      ConnectMiddleware,
      AUTO_MIDDLEWARE,
    )?.value;
    expect(connectClassMeta).toEqual({ enabled: true, order: 200 });

    const autoApp = await HttpFactory.create(
      defineModule({
        name: "RpcAutoMountOn",
        imports: [
          RpcModule.forRoot({ router }),
          ConnectModule.forRoot({ services: [service] }),
          HttpModule.forRoot(),
        ],
      }),
    );
    try {
      const rpcRes = await autoApp.inject("/rpc/hello");
      expect(rpcRes.status).toBe(200);
      expect(await rpcRes.json()).toEqual({ result: { from: "rpc" } });

      const connectRes = await autoApp.inject(
        new Request("http://sunx.test/acme.auto.v1.AutoService/Say", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(connectRes.status).toBe(200);
      expect(await connectRes.json()).toEqual({ from: "connect" });
    } finally {
      await autoApp.close();
    }

    const manualApp = await HttpFactory.create(
      defineModule({
        name: "RpcAutoMountOff",
        imports: [
          RpcModule.forRoot({ router, autoMount: false }),
          ConnectModule.forRoot({ services: [service], autoMount: false }),
          HttpModule.forRoot(),
        ],
      }),
    );
    try {
      expect(
        Object.getOwnPropertyDescriptor(manualApp.get(RpcMiddleware), AUTO_MIDDLEWARE)?.value,
      ).toEqual({ enabled: false, order: 200 });
      expect(
        Object.getOwnPropertyDescriptor(manualApp.get(ConnectMiddleware), AUTO_MIDDLEWARE)?.value,
      ).toEqual({ enabled: false, order: 200 });

      expect((await manualApp.inject("/rpc/hello")).status).toBe(404);
      expect(
        (
          await manualApp.inject(
            new Request("http://sunx.test/acme.auto.v1.AutoService/Say", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({}),
            }),
          )
        ).status,
      ).toBe(404);
    } finally {
      await manualApp.close();
    }
  });

  test("exposes RpcServer globally when global: true", async () => {
    const router = defineRpcRouter({ ping: defineProcedure.query(() => "ok") });
    const READ_RPC = createToken<string>("test:read-rpc");

    @Injectable(RpcServer)
    @Controller("/diag")
    class DiagController {
      constructor(private readonly rpc: RpcServer) {}

      @Get("/")
      info() {
        return { procedures: this.rpc.procedures };
      }
    }

    const Consumer = defineModule({
      name: "Consumer",
      providers: [
        DiagController,
        {
          provide: READ_RPC,
          inject: [RpcServer] as const,
          useFactory: (rpc: RpcServer) => rpc.prefix,
        },
      ],
      exports: [READ_RPC],
    });

    const app = await createApp(
      defineModule({
        name: "RootGlobalRpc",
        imports: [RpcModule.forRoot({ router, global: true }), Consumer],
      }),
    );
    try {
      await app.init();
      expect(app.get(READ_RPC)).toBe("/rpc");
    } finally {
      await app.close();
    }
  });

  test("attaches telemetry observers dynamically with source deduplication", async () => {
    const router = defineRpcRouter({
      echo: defineProcedure.input((v) => v as { msg: string }).query(({ input }) => input.msg),
    });
    const server = createRpcServer({ router });

    expect((server as unknown as Record<PropertyKey, unknown>)[TELEMETRY_KIND]).toBe("rpc");
    const attach = (server as unknown as Record<PropertyKey, unknown>)[TELEMETRY_ATTACH] as (
      obs: RpcObserver,
    ) => void;
    expect(typeof attach).toBe("function");

    const source = Symbol("otel-source");
    const seen: string[] = [];
    const obsA: RpcObserver & Record<PropertyKey, unknown> = {
      [TELEMETRY_SOURCE]: source,
      onCall(o) {
        seen.push(`a:${o.procedure}:${o.outcome}`);
      },
    };
    const obsB: RpcObserver & Record<PropertyKey, unknown> = {
      [TELEMETRY_SOURCE]: source,
      onCall(o) {
        seen.push(`b:${o.procedure}:${o.outcome}`);
      },
    };
    const plainObs: RpcObserver = {
      onCall(o) {
        seen.push(`p:${o.procedure}:${o.outcome}`);
      },
    };

    expect(await server.call("echo", { msg: "before" })).toBe("before");
    expect(seen).toEqual([]);

    attach.call(server, obsA);
    attach.call(server, obsB); // deduped by source
    attach.call(server, plainObs);
    attach.call(server, plainObs); // deduped by identity

    expect(await server.call("echo", { msg: "after" })).toBe("after");
    expect(seen).toEqual(["a:echo:success", "p:echo:success"]);
    expect(() => attach.call(server, {} as RpcObserver)).toThrow(RpcConfigurationError);
  });
});
