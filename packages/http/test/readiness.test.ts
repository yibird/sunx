import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  defineController,
  Get,
  HttpFactory,
  HttpModule,
  OnUpgrade,
  Sse,
  WebSocket as WebSocketEndpoint,
  type HttpMiddleware,
} from "../index.ts";
import { localMetadata } from "./support.ts";

const upgrade = {
  Connection: "Upgrade",
  Upgrade: "websocket",
  "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
};

for (const outcome of ["resolve", "reject"]) {
  test(`managed HTTP gates TCP until the last Ready hook settles (${outcome})`, async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];

    class Business {
      async onApplicationReady() {
        entered.resolve();
        await gate.promise;
      }
    }

    @Controller()
    class Routes {
      @Get("/sync")
      sync() {
        calls.push("sync");
        return "ok";
      }

      @Get("/async")
      async read() {
        calls.push("async");
        await Promise.resolve();
        return "ok";
      }

      @Get("/files/*")
      fallback() {
        calls.push("fallback");
        return "ok";
      }

      @Sse("/events")
      async *events() {
        calls.push("sse");
        yield { data: "ok" };
      }
    }

    @WebSocketEndpoint("/ws")
    class Gateway {
      @OnUpgrade()
      upgrade() {
        calls.push("ws");
        return false;
      }
    }
    for (const type of [Business, Routes, Gateway]) localMetadata(type);

    // Keep both native handlers on the zero-argument fast path.
    const middleware: HttpMiddleware = {
      pathPrefix: "/files",
      handle(ctx, next) {
        calls.push(`middleware:${ctx.path}`);
        return next();
      },
    };
    const http = HttpModule.forRoot({
      server: { hostname: "127.0.0.1", port: 0 },
      middleware: [middleware],
      shutdown: { allowDuringDrain: (req) => new URL(req.url).pathname === "/sync" },
    });
    const feature = defineModule({ providers: [Business, Routes, Gateway] });
    await using app = await HttpFactory.create({ imports: [http, feature] });
    const starting = app.start();
    const timer = setTimeout(() => entered.reject(new Error("Ready hook not reached")), 2_000);
    try {
      await Promise.race([entered.promise, starting]);
      const { server } = app;
      expect(server.url).toBeDefined();
      const url = server.url!;
      const probe = async (path: string, init?: RequestInit) => {
        const res = await fetch(new URL(path, url), {
          ...init,
          signal: AbortSignal.timeout(2_000),
        });
        await res.text();
        return res.status;
      };
      const requests = [
        ["/sync", 200],
        ["/async", 200],
        ["/files/a/b", 200],
        ["/missing", 404],
        ["/sync", 200, { method: "HEAD" }],
        ["/events", 200],
        ["/ws", 403, { headers: upgrade }],
      ] as const;

      expect(server.state).toBe("starting");
      for (const [path, , init] of requests) {
        expect(await probe(path, init), path).toBe(503);
      }
      expect(calls).toEqual([]);
      if (outcome === "reject") {
        gate.reject(new Error("business not ready"));
        await expect(starting).rejects.toThrow("business not ready");
        expect(server.state).toBe("stopped");
        expect(server.url).toBeUndefined();
        await expect(probe("/sync")).rejects.toMatchObject({ code: "ECONNREFUSED" });
        expect(calls).toEqual([]);
        return;
      }

      gate.resolve();
      await starting;
      expect(server.state).toBe("listening");
      for (const [path, status, init] of requests) {
        expect(await probe(path, init), path).toBe(status);
      }
      expect(calls).toContain("middleware:/files/*");
    } finally {
      clearTimeout(timer);
      gate.resolve();
      await starting.catch(() => undefined);
    }
  });
}

test("pre-start inject orders and deduplicates cross-package middleware and telemetry", async () => {
  const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");
  const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
  const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
  const calls: string[] = [];
  const record =
    (name: string): HttpMiddleware["handle"] =>
    (_ctx, next) => {
      calls.push(name);
      return next();
    };
  function auto(name: string, order: number) {
    return class {
      static readonly inject = [];
      static readonly [AUTO_MIDDLEWARE] = { enabled: true, order };
      handle = record(name);
    };
  }
  const Explicit = auto("explicit", 300);
  const ctrl = defineController((r) => {
    r.get("/", () => {
      calls.push("handler");
      return "ok";
    });
  });
  await using app = await HttpFactory.create({
    providers: [auto("rpc", 200), auto("auth", 100), Explicit, ctrl],
    imports: [HttpModule.forRoot({ middleware: [Explicit] })],
  });
  const server = app.server as typeof app.server & {
    [TELEMETRY_ATTACH](mw: HttpMiddleware): void;
  };
  const telemetry = { [TELEMETRY_SOURCE]: {}, handle: record("telemetry") };
  server[TELEMETRY_ATTACH](telemetry);
  server[TELEMETRY_ATTACH]({ ...telemetry, handle: record("duplicate") });

  expect(await (await app.inject("/")).text()).toBe("ok");
  expect(server.state).toBe("idle");
  expect(server.url).toBeUndefined();
  expect(calls).toEqual(["telemetry", "explicit", "auth", "rpc", "handler"]);
});
