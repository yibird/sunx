import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineModule, Injectable } from "@sunxjs/core";
import {
  Controller,
  defineController,
  Delete,
  Get,
  HttpFactory,
  HttpModule,
  OnClose,
  OnMessage,
  OnOpen,
  OnUpgrade,
  Post,
  SseStream,
  WebSocket,
  type HttpContext,
  type SocketContext,
  type UpgradeContext,
} from "@sunxjs/http";
import { MemoryWebSocketPubSub } from "@sunxjs/http/pubsub";
import { basicAuth, getBasicAuthUser } from "@sunxjs/http-basic-auth";
import { httpCache, MemoryResponseCacheStore } from "@sunxjs/http-cache";
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";
import { etag } from "@sunxjs/http-etag";
import { health } from "@sunxjs/http-health";
import { helmet } from "@sunxjs/http-helmet";
import { serveStatic } from "@sunxjs/http-static";
import { timing } from "@sunxjs/http-timing";
import { LocalStorageDriver, StorageManager, StorageModule } from "@sunxjs/storage";

export interface HubMetrics {
  catalogHits: number;
  sseAborts: number;
  wsConnections: number;
  wsDisconnections: number;
}

export async function createRealtimeCollabHub() {
  const rootDir = mkdtempSync(join(tmpdir(), "sunx-collab-hub-"));
  const uploadDir = join(rootDir, "uploads");
  const staticDir = join(rootDir, "public");
  mkdirSync(uploadDir, { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "assets", "banner.txt"), "Sunx Collab Hub v1");
  writeFileSync(join(staticDir, ".env"), "TOP_SECRET=must-not-serve");

  const pubsub = new MemoryWebSocketPubSub();
  const metrics: HubMetrics = {
    catalogHits: 0,
    sseAborts: 0,
    wsConnections: 0,
    wsDisconnections: 0,
  };
  let isReady = true;
  const activeSseStreams = new Set<SseStream>();

  @Injectable(StorageManager)
  @Controller("/api/files")
  class FilesController {
    constructor(private readonly storage: StorageManager) {}

    @Post("/")
    async upload(ctx: HttpContext) {
      const form = await ctx.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return ctx.json({ error: "missing file field" }, { status: 400 });
      }
      const key = `uploads/${file.name}`;
      const bytes = new Uint8Array(await file.arrayBuffer());
      await this.storage.disk("local").put(key, bytes, {
        contentType: file.type || "application/octet-stream",
      });
      const meta = await this.storage.disk("local").stat(key);
      return ctx.json(
        {
          key,
          size: meta?.size ?? bytes.byteLength,
          contentType: file.type || "application/octet-stream",
        },
        { status: 201 },
      );
    }

    @Get("/:name")
    async download(ctx: HttpContext<{ name: string }>) {
      const key = `uploads/${ctx.params.name}`;
      const exists = await this.storage.disk("local").exists(key);
      if (!exists) return ctx.json({ error: "not found" }, { status: 404 });
      const data = await this.storage.disk("local").getBytes(key);
      if (!data) return ctx.json({ error: "not found" }, { status: 404 });
      return new Response(new Uint8Array(data), {
        headers: { "content-type": "application/octet-stream" },
      });
    }

    @Delete("/:name")
    async remove(ctx: HttpContext<{ name: string }>) {
      const key = `uploads/${ctx.params.name}`;
      await this.storage.disk("local").delete(key);
      return ctx.json({ deleted: key });
    }
  }

  const SessionAndFeedController = defineController(
    { name: "SessionAndFeedController", path: "/api" },
    (r) => {
      r.post("/session/login", async (ctx) => {
        const body = (await ctx.req.json()) as { username: string };
        await ctx.session.regenerate();
        ctx.session.set("username", body.username);
        return { loggedIn: true, username: body.username, sid: ctx.session.id };
      });

      r.get("/session/me", (ctx) => ({
        username: (ctx.session.get("username") as string | undefined) ?? null,
        sid: ctx.session.id,
      }));

      r.post("/session/logout", (ctx) => {
        ctx.session.destroy();
        return { loggedOut: true };
      });

      r.get("/catalog", () => {
        metrics.catalogHits += 1;
        return { version: "1.0", hits: metrics.catalogHits, items: ["doc-1", "doc-2"] };
      });

      r.get("/slow", async (ctx) => {
        const delayMs = Number(ctx.query.get("ms") ?? "80");
        await Bun.sleep(delayMs);
        return { completed: true, delayMs };
      });

      r.sse("/feed", (ctx) => {
        const stream = new SseStream({
          heartbeat: 0,
          maxQueueSize: 4,
          onBackpressure: "drop",
        });
        activeSseStreams.add(stream);
        const lastId = ctx.headers.get("last-event-id");
        stream.send({ id: "1", event: "connected", data: { resumedFrom: lastId ?? null } });
        ctx.onAbort(() => {
          metrics.sseAborts += 1;
          activeSseStreams.delete(stream);
          stream.close();
        });
        stream.onClose(() => {
          activeSseStreams.delete(stream);
        });
        return stream;
      });
    },
  );

  const OpsController = defineController({ name: "OpsController", path: "/ops" }, (r) => {
    r.get("/stats", (ctx) => ({
      operator: getBasicAuthUser(ctx) ?? null,
      wsConnections: metrics.wsConnections,
      activeStreams: activeSseStreams.size,
    }));
  });

  @WebSocket("/ws/rooms")
  class CollabRoomGateway {
    static inject = [];

    @OnUpgrade()
    onUpgrade(ctx: UpgradeContext) {
      const roomId = ctx.query.get("room") ?? "lobby";
      return { allow: true, data: { roomId } };
    }

    @OnOpen()
    onOpen(ctx: SocketContext<{ roomId: string }>) {
      metrics.wsConnections += 1;
      const room = `room:${ctx.data.roomId}`;
      ctx.ws.subscribe(room);
      ctx.send(JSON.stringify({ type: "joined", room: ctx.data.roomId }));
    }

    @OnMessage()
    onMessage(ctx: SocketContext<{ roomId: string }>, raw: string | Uint8Array) {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      const room = `room:${ctx.data.roomId}`;
      ctx.ws.publish(room, JSON.stringify({ type: "message", room: ctx.data.roomId, text }));
    }

    @OnClose()
    onClose() {
      metrics.wsDisconnections += 1;
    }
  }

  const app = await HttpFactory.create(
    defineModule({
      name: "RealtimeCollabHubRoot",
      imports: [
        StorageModule.forRoot({
          global: true,
          default: "local",
          disks: {
            local: { driver: new LocalStorageDriver({ root: uploadDir }) },
          },
        }),
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          shutdown: { drainDelay: 120 },
          session: {
            secret: "collab-hub-session-secret-32-bytes!!",
            name: "hub_sid",
            ttl: 60_000,
          },
          websocket: { pubsub },
          middleware: [
            timing(),
            helmet(),
            cors({ origin: ["https://collab.sunx.dev"], credentials: true }),
            health({ checks: { storage: () => isReady } }),
            {
              // Workaround for 0.0.5 unmatchedChain ignoring pathPrefix (fixed in workspace 0.0.6-rc)
              ...basicAuth({
                users: { ops: "ops-pass-2026" },
                realm: "Ops",
                skip: (ctx) => !ctx.path.startsWith("/ops"),
              }),
              pathPrefix: "/ops",
            },
            {
              ...csrf({
                trustedOrigins: ["https://collab.sunx.dev"],
                skip: (ctx) => !ctx.path.startsWith("/api"),
              }),
              pathPrefix: "/api",
            },
            {
              ...httpCache({ ttl: 10_000, store: new MemoryResponseCacheStore() }),
              matchPaths: ["/api/catalog"],
            },
            {
              ...etag(),
              matchPaths: ["/api/catalog"],
            },
            {
              ...serveStatic({ root: staticDir, dotfiles: "ignore" }),
              pathPrefix: "/assets",
            },
          ],
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [FilesController, SessionAndFeedController, OpsController, CollabRoomGateway],
    }),
    { logger: false },
  );

  return {
    app,
    pubsub,
    metrics,
    activeSseStreams,
    setReady: (next: boolean) => {
      isReady = next;
    },
    broadcastFeed: (event: string, data: unknown) => {
      for (const s of activeSseStreams) {
        s.send({ event, data });
      }
    },
    cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
  };
}

if (import.meta.main) {
  const hub = await createRealtimeCollabHub();
  const srv = await hub.app.listen(0);
  console.log("Realtime Collab Hub listening on", srv.url);
  await hub.app.close();
  hub.cleanup();
}
