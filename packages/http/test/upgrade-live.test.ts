import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  WebSocket as WebSocketEndpoint,
  Get,
  HttpFactory,
  HttpModule,
  HttpShutdownTimeoutError,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  type HttpApp,
  type HttpContext,
  type HttpMiddleware,
  type SocketContext,
  type UpgradeContext,
  type UpgradeResult,
} from "../index.ts";
import { localMetadata } from "./support.ts";

const apps: HttpApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

test("live Bun.serve exposes ctx.ip via server.requestIP and trustedProxies, and handles CORS OPTIONS preflight", async () => {
  @Controller("/live")
  class LiveIpController {
    @Get("/ip")
    read(ctx: HttpContext) {
      return { ip: ctx.ip };
    }
  }
  localMetadata(LiveIpController);

  const preflightMw: HttpMiddleware = {
    handle(ctx, next) {
      if (ctx.method === "OPTIONS" && ctx.headers.get("origin") === "https://browser.test") {
        return new Response(null, {
          status: 204,
          headers: { "access-control-allow-origin": "https://browser.test" },
        });
      }
      return next();
    },
  };

  const feature = defineModule({ name: "LiveIp", providers: [LiveIpController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [preflightMw],
          server: { port: 0, hostname: "127.0.0.1", trustedProxies: 1 },
        }),
      ],
    }),
  );
  apps.push(app);
  const server = await app.listen();
  const base = server.url!.replace(/\/$/, "");

  // 无 XFF 时通过 server.requestIP 拿到真实回环地址。
  const direct = await fetch(`${base}/live/ip`);
  expect(direct.status).toBe(200);
  const directBody = (await direct.json()) as { ip: string };
  expect(directBody.ip).toBeTruthy();

  // 带 XFF 时按 trustedProxies: 1 提取客户端 IP。
  const proxied = await fetch(`${base}/live/ip`, {
    headers: { "x-forwarded-for": "198.51.100.42" },
  });
  expect(await proxied.json()).toEqual({ ip: "198.51.100.42" });

  // 真实网络层 OPTIONS 预检返回 204 + CORS 头。
  const preflight = await fetch(`${base}/live/ip`, {
    method: "OPTIONS",
    headers: {
      origin: "https://browser.test",
      "access-control-request-method": "GET",
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://browser.test");
});

test("live draining exempts built-in healthCheck liveness and custom shutdown.allowDuringDrain while returning 503 for traffic and readiness", async () => {
  @Controller("/k8s")
  class K8sController {
    @Get("/api")
    api() {
      return { ok: true };
    }

    @Get("/internal-health")
    internalHealth() {
      return { internal: "alive" };
    }
  }
  localMetadata(K8sController);

  const probeMw: HttpMiddleware = {
    matchMethods: ["GET", "HEAD"],
    matchPaths: ["/livez", "/readyz"],
    drainExemptPaths: ["/livez"],
    handle(ctx, next) {
      const p = new URL(ctx.request.url).pathname;
      if (p === "/livez") return ctx.json({ status: "ok" });
      if (p === "/readyz") return ctx.json({ status: "ok", checks: {} });
      return next();
    },
  };

  const feature = defineModule({ name: "K8s", providers: [K8sController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [probeMw],
          server: { port: 0, hostname: "127.0.0.1" },
          shutdown: {
            drainDelay: 150,
            timeout: 2_000,
            allowDuringDrain: (req) => new URL(req.url).pathname === "/k8s/internal-health",
          },
        }),
      ],
    }),
  );
  apps.push(app);
  const server = await app.listen();
  const base = server.url!.replace(/\/$/, "");

  const stopping = app.stop();
  while (!server.draining) await Bun.sleep(1);

  // 普通业务路由与 /readyz 在排空期返回 503。
  expect((await fetch(`${base}/k8s/api`)).status).toBe(503);
  expect((await fetch(`${base}/readyz`)).status).toBe(503);

  // 内置 healthCheck /livez 与自定义 allowDuringDrain 在排空期继续返回 200！
  const livez = await fetch(`${base}/livez`);
  expect(livez.status).toBe(200);
  expect(await livez.json()).toEqual({ status: "ok" });

  const custom = await fetch(`${base}/k8s/internal-health`);
  expect(custom.status).toBe(200);
  expect(await custom.json()).toEqual({ internal: "alive" });

  await stopping;
  expect(server.state).toBe("stopped");
});

test("live WebSocket @OnUpgrade passes custom data to SocketContext.data and server.publish() broadcasts to topics", async () => {
  const closedData: Array<Readonly<Record<string, unknown>>> = [];
  const openedPromise = Promise.withResolvers<void>();

  @WebSocketEndpoint("/ws-data")
  class DataGateway {
    @OnUpgrade()
    upgrade(ctx: UpgradeContext): UpgradeResult {
      const token = ctx.request.headers.get("x-token");
      if (token === "deny-obj") return { allow: false };
      return { allow: true, data: { userId: token ?? "guest", role: "member" } };
    }

    @OnOpen()
    open(ctx: SocketContext): void {
      ctx.ws.subscribe("room:announcements");
      ctx.send(JSON.stringify({ phase: "open", data: ctx.data }));
      openedPromise.resolve();
    }

    @OnMessage()
    message(ctx: SocketContext, payload: string): void {
      ctx.send(JSON.stringify({ phase: "message", payload, data: ctx.data }));
    }

    @OnClose()
    close(ctx: SocketContext): void {
      closedData.push(ctx.data);
    }
  }
  localMetadata(DataGateway);

  const feature = defineModule({ name: "WsData", providers: [DataGateway] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ server: { port: 0, hostname: "127.0.0.1" } })],
    }),
  );
  apps.push(app);
  const server = await app.listen();
  const httpBase = server.url!.replace(/\/$/, "");
  const wsBase = httpBase.replace(/^http/, "ws");

  // { allow: false } 返回 403。
  const denied = await fetch(`${httpBase}/ws-data`, { headers: { "x-token": "deny-obj" } });
  expect(denied.status).toBe(403);

  // { allow: true, data } 透传至 @OnOpen / @OnMessage / @OnClose，且支持 server.publish() / app.publish() 广播。
  const received: string[] = [];
  const ws = new WebSocket(`${wsBase}/ws-data`, { headers: { "x-token": "user-7" } } as never);
  const gotBroadcast = Promise.withResolvers<void>();
  ws.addEventListener("message", (event) => {
    const msg = String(event.data);
    received.push(msg);
    if (msg === "broadcast-via-app") gotBroadcast.resolve();
  });

  await openedPromise.promise;
  // 等待 open 消息送达后再发消息并广播。
  for (let i = 0; i < 50 && received.length < 1; i++) await Bun.sleep(5);
  expect(JSON.parse(received[0]!)).toEqual({
    phase: "open",
    data: { userId: "user-7", role: "member" },
  });

  ws.send("hello");
  for (let i = 0; i < 50 && received.length < 2; i++) await Bun.sleep(5);
  expect(JSON.parse(received[1]!)).toEqual({
    phase: "message",
    payload: "hello",
    data: { userId: "user-7", role: "member" },
  });

  const sent1 = server.publish("room:announcements", "broadcast-via-server");
  const sent2 = app.publish("room:announcements", "broadcast-via-app");
  expect(sent1).toBeGreaterThan(0);
  expect(sent2).toBeGreaterThan(0);
  await gotBroadcast.promise;
  expect(received).toContain("broadcast-via-server");
  expect(received).toContain("broadcast-via-app");

  const closed = new Promise<void>((resolve) => {
    ws.addEventListener("close", () => resolve(), { once: true });
    setTimeout(resolve, 500);
  });
  ws.close();
  await closed;
  for (let i = 0; i < 50 && closedData.length === 0; i++) await Bun.sleep(5);
  expect(closedData).toEqual([{ userId: "user-7", role: "member" }]);
});

test("drain respects the shutdown timeout and aborts the socket signal after @OnClose returns", async () => {
  const closing = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();

  @WebSocketEndpoint("/slow-close")
  class SlowCloseGateway {
    @OnClose()
    async close(ctx: SocketContext) {
      ctx.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      closing.resolve(ctx.signal);
      await release.promise;
    }
  }
  localMetadata(SlowCloseGateway);

  const app = await HttpFactory.create(
    defineModule({
      name: "SlowClose",
      providers: [SlowCloseGateway],
      imports: [
        HttpModule.forRoot({
          server: { port: 0, hostname: "127.0.0.1" },
          shutdown: { timeout: 50 },
        }),
      ],
    }),
  );
  apps.push(app);
  const server = await app.listen();
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/slow-close`);
  ws.addEventListener("open", () => ws.close(), { once: true });
  ws.addEventListener("error", () => closing.reject(new Error("WebSocket failed")), { once: true });
  try {
    const signal = await closing.promise;
    await expect(server.drain()).rejects.toThrow(HttpShutdownTimeoutError);
    expect(server.state).toBe("stopped");
    expect(signal.aborted).toBe(false);
  } finally {
    release.resolve();
  }
  await aborted.promise;
});
