import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createEventBus, createLogger, defineModule } from "@sunxjs/core";
import {
  Controller,
  defineController,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type SessionRecord,
  type SessionStore,
} from "@sunxjs/http";
import {
  Idempotent,
  IdempotencyMiddleware,
  IdempotencyModule,
  MemoryIdempotencyStore,
} from "@sunxjs/idempotency";
import { signWebhookPayload, webhook } from "@sunxjs/http-webhook";
import { DevToolsModule } from "@sunxjs/devtools";
import { defineMcpServer, McpModule } from "@sunxjs/mcp";
import {
  MemoryScheduleLock,
  RedisScheduleLock,
  ScheduleModule,
  Scheduler,
  type RedisLockClient,
} from "@sunxjs/schedule";
import { MemoryQueueDriver, QueueManager, QueueModule } from "@sunxjs/queue";
import { RedisQueueDriver, type RedisQueueClient } from "@sunxjs/queue/redis";
import {
  AUTH_EVENTS,
  AuthService,
  CacheAuthStore,
  defineAuth,
  MemoryAuthStore,
} from "@sunxjs/auth";
import { createCache, MemoryStore } from "@sunxjs/cache";
import { LocalStorageDriver } from "@sunxjs/storage";
import { createMailer } from "@sunxjs/email";
import { WebhookEmailTransport } from "@sunxjs/email/webhook";
import { createSaasAppModule } from "../examples/saas-api/src/app.module.ts";
import { FullstackApiModule } from "../examples/monorepo-fullstack/api/app.module.ts";
import { createRealtimeModule } from "../examples/realtime-collab/src/app.module.ts";

/**
 * Aligns execution onto a fresh millisecond boundary and launches both calls
 * synchronously in the exact same millisecond (simulating double-click, retry,
 * and concurrent webhook replay).
 */
async function fireTwiceSameMs<A, B>(
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<{
  readonly launchDeltaMs: number;
  readonly results: readonly [PromiseSettledResult<A>, PromiseSettledResult<B>];
}> {
  const start = Date.now();
  while (Date.now() === start) {
    // spin briefly (< 1 ms) so both launches land at the start of a fresh millisecond
  }
  const t1 = Date.now();
  const p1 = first();
  const p2 = second();
  const t2 = Date.now();
  const results = await Promise.allSettled([p1, p2]);
  return { launchDeltaMs: t2 - t1, results };
}

function fulfilled<T>(res: PromiseSettledResult<T>): T {
  if (res.status !== "fulfilled") {
    throw new Error(`Expected fulfilled promise, got rejected: ${String(res.reason)}`);
  }
  return res.value;
}

/** Async Redis-like fake client with microtask RTT latency to expose TOCTOU races. */
function createAsyncFakeRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const streams = new Map<string, Array<{ id: string; fields: string[] }>>();
  const zsets = new Map<string, Map<string, number>>();
  let streamSeq = 1;

  const tick = () => new Promise<void>((r) => queueMicrotask(r));

  const client: RedisQueueClient & RedisLockClient = {
    async set(key: string, value: string, ...args: unknown[]) {
      await tick();
      const hasNx = args.includes("NX");
      if (hasNx && strings.has(key)) return null;
      strings.set(key, value);
      return "OK";
    },
    async eval(script: string, keys: string[], args: string[]) {
      await tick();
      if (script.includes("DEL") && keys[0] && args[0]) {
        if (strings.get(keys[0]) === args[0]) {
          strings.delete(keys[0]);
          return 1;
        }
        return 0;
      }
      return 1;
    },
    async send(command: string, args: string[]): Promise<unknown> {
      await tick();
      const cmd = command.toUpperCase();
      if (cmd === "HGET") {
        return hashes.get(args[0]!)?.get(args[1]!) ?? null;
      }
      if (cmd === "HSET") {
        let h = hashes.get(args[0]!);
        if (!h) {
          h = new Map();
          hashes.set(args[0]!, h);
        }
        for (let i = 1; i < args.length; i += 2) {
          h.set(args[i]!, args[i + 1]!);
        }
        return 1;
      }
      if (cmd === "HDEL") {
        const h = hashes.get(args[0]!);
        if (!h) return 0;
        let removed = 0;
        for (let i = 1; i < args.length; i++) {
          if (h.delete(args[i]!)) removed++;
        }
        return removed;
      }
      if (cmd === "ZREM") {
        const z = zsets.get(args[0]!);
        if (!z) return 0;
        let removed = 0;
        for (let i = 1; i < args.length; i++) {
          if (z.delete(args[i]!)) removed++;
        }
        return removed;
      }
      if (cmd === "XADD") {
        const key = args[0]!;
        let list = streams.get(key);
        if (!list) {
          list = [];
          streams.set(key, list);
        }
        const id = `${Date.now()}-${streamSeq++}`;
        const starIdx = args.indexOf("*");
        list.push({ id, fields: args.slice(starIdx + 1) });
        return id;
      }
      if (cmd === "XRANGE") {
        const list = streams.get(args[0]!) ?? [];
        const startId = args[1]!;
        const endId = args[2]!;
        return list
          .filter((e) => (startId === "-" || e.id >= startId) && (endId === "+" || e.id <= endId))
          .map((e) => [e.id, e.fields]);
      }
      if (cmd === "XDEL") {
        const list = streams.get(args[0]!);
        if (!list) return 0;
        const target = args[1]!;
        const idx = list.findIndex((e) => e.id === target);
        if (idx === -1) return 0;
        list.splice(idx, 1);
        return 1;
      }
      if (cmd === "EVALSHA") {
        throw new Error("NOSCRIPT No matching script.");
      }
      if (cmd === "EVAL") {
        const script = args[0]!;
        const numKeys = Number(args[1]!);
        const keys = args.slice(2, 2 + numKeys);
        const argv = args.slice(2 + numKeys);

        // Atomic replayDeadLetter Lua script support
        if (script.includes("XRANGE") && script.includes("XADD") && script.includes("XDEL")) {
          const dlqKey = keys[0]!;
          const dlqIndexKey = keys[1]!;
          const jobsKey = keys[2]!;
          const completedKey = keys[3]!;
          const streamKey = keys[4]!;
          const jobId = argv[0]!;
          const nowMs = Number(argv[1]!);
          const dlqIdx = hashes.get(dlqIndexKey);
          const entryId = dlqIdx?.get(jobId);
          if (!entryId) return 0;
          const dlqList = streams.get(dlqKey) ?? [];
          const idx = dlqList.findIndex((e) => e.id === entryId);
          dlqIdx!.delete(jobId);
          if (idx === -1) return 0;
          const match = dlqList[idx]!;
          dlqList.splice(idx, 1);
          const recIdx = match.fields.indexOf("record");
          if (recIdx === -1) return 0;
          const record = JSON.parse(match.fields[recIdx + 1]!) as Record<string, unknown>;
          const existingRaw = hashes.get(jobsKey)?.get(jobId);
          const existing = existingRaw
            ? (JSON.parse(existingRaw) as Record<string, unknown>)
            : undefined;
          const replayed: Record<string, unknown> = {
            id: record.id,
            queue: record.queue,
            name: record.name,
            payload: record.payload,
            headers: record.headers,
            attempt: 0,
            maxAttempts: record.maxAttempts,
            delay: 0,
            createdAt: record.createdAt,
            availableAt: nowMs,
            status: "waiting",
          };
          if (existing?.backoff !== undefined) replayed.backoff = existing.backoff;
          if (existing?.timeout !== undefined) replayed.timeout = existing.timeout;
          if (existing?.deduplicationKey !== undefined) {
            replayed.deduplicationKey = existing.deduplicationKey;
          }
          if (existing?.driverOptions !== undefined)
            replayed.driverOptions = existing.driverOptions;
          zsets.get(completedKey)?.delete(jobId);
          let jobsH = hashes.get(jobsKey);
          if (!jobsH) {
            jobsH = new Map();
            hashes.set(jobsKey, jobsH);
          }
          jobsH.set(jobId, JSON.stringify(replayed));
          let sList = streams.get(streamKey);
          if (!sList) {
            sList = [];
            streams.set(streamKey, sList);
          }
          sList.push({ id: `${Date.now()}-${streamSeq++}`, fields: ["jobId", jobId] });
          return 1;
        }

        // Atomic enqueue Lua script support
        if (script.includes("XADD") && script.includes("HSET")) {
          const jobsKey = keys[0]!;
          const streamKey = keys[2]!;
          const dedupKey = keys[3];
          const jobId = argv[0]!;
          const raw = argv[1]!;
          if (dedupKey) {
            const existing = strings.get(dedupKey);
            if (existing) return existing;
            strings.set(dedupKey, jobId);
          }
          let h = hashes.get(jobsKey);
          if (!h) {
            h = new Map();
            hashes.set(jobsKey, h);
          }
          h.set(jobId, raw);
          let list = streams.get(streamKey);
          if (!list) {
            list = [];
            streams.set(streamKey, list);
          }
          list.push({ id: `${Date.now()}-${streamSeq++}`, fields: ["jobId", jobId] });
          return 1;
        }
      }
      return null;
    },
  };

  return { client, strings, hashes, streams, zsets };
}

describe("Same-millisecond duplicate firing across write endpoints, webhooks, and jobs", () => {
  // ─── 1. Example Apps Write Endpoints ────────────────────────────────────────

  test("examples/saas-api POST /api/users: double-click in same ms does not create duplicate users", async () => {
    await using app = await HttpFactory.create(createSaasAppModule({ devTools: false }), {
      logger: false,
    });
    await app.bootstrap();

    const payload = { name: "Alice", email: "alice@example.com" };
    const { results } = await fireTwiceSameMs(
      () =>
        app.inject({
          method: "POST",
          path: "/api/users",
          headers: { "idempotency-key": "user-create-alice-1" },
          json: payload,
        }),
      () =>
        app.inject({
          method: "POST",
          path: "/api/users",
          headers: { "idempotency-key": "user-create-alice-1" },
          json: payload,
        }),
    );

    const r1 = fulfilled(results[0]);
    const r2 = fulfilled(results[1]);
    expect(r1.status).toBeLessThan(500);
    expect(r2.status).toBeLessThan(500);

    const listRes = await app.inject("/api/users");
    const users = (await listRes.json()) as Array<{ id: string; email: string }>;
    const alices = users.filter((u) => u.email === "alice@example.com");
    expect(alices).toHaveLength(1);
  });

  test("examples/saas-api POST /mcp create_user: duplicate call in same ms does not create duplicate users", async () => {
    await using app = await HttpFactory.create(createSaasAppModule({ devTools: false }), {
      logger: false,
    });
    await app.bootstrap();

    const rpcBody = {
      jsonrpc: "2.0",
      id: "req-create-bob",
      method: "tools/call",
      params: { name: "create_user", arguments: { name: "Bob", email: "bob@example.com" } },
    };
    const { results } = await fireTwiceSameMs(
      () =>
        app.inject({
          method: "POST",
          path: "/mcp",
          headers: { "mcp-session-id": "sess-1" },
          json: rpcBody,
        }),
      () =>
        app.inject({
          method: "POST",
          path: "/mcp",
          headers: { "mcp-session-id": "sess-1" },
          json: rpcBody,
        }),
    );

    const r1 = fulfilled(results[0]);
    const r2 = fulfilled(results[1]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const listRes = await app.inject("/api/users");
    const users = (await listRes.json()) as Array<{ id: string; email: string }>;
    const bobs = users.filter((u) => u.email === "bob@example.com");
    expect(bobs).toHaveLength(1);
  });

  test("examples/monorepo-fullstack POST /api/todos & PATCH /api/todos/:id: double-click does not duplicate or flip back", async () => {
    await using app = await HttpFactory.create(FullstackApiModule, { logger: false });
    await app.bootstrap();

    const { results: createResults } = await fireTwiceSameMs(
      () =>
        app.inject({
          method: "POST",
          path: "/api/todos",
          headers: { "idempotency-key": "todo-create-1" },
          json: { title: "Ship idempotency" },
        }),
      () =>
        app.inject({
          method: "POST",
          path: "/api/todos",
          headers: { "idempotency-key": "todo-create-1" },
          json: { title: "Ship idempotency" },
        }),
    );
    const c1 = fulfilled(createResults[0]);
    const c2 = fulfilled(createResults[1]);
    expect(c1.status).toBeLessThan(500);
    expect(c2.status).toBeLessThan(500);

    const listAfterCreate = (await (await app.inject("/api/todos")).json()) as Array<{
      id: string;
      title: string;
      done: boolean;
    }>;
    const matching = listAfterCreate.filter((t) => t.title === "Ship idempotency");
    expect(matching).toHaveLength(1);

    // Double-clicking toggle on the newly created todo in the exact same millisecond
    const todoId = matching[0]!.id;
    const { results: toggleResults } = await fireTwiceSameMs(
      () =>
        app.inject({
          method: "PATCH",
          path: `/api/todos/${todoId}`,
          headers: { "idempotency-key": `todo-toggle-${todoId}-1` },
        }),
      () =>
        app.inject({
          method: "PATCH",
          path: `/api/todos/${todoId}`,
          headers: { "idempotency-key": `todo-toggle-${todoId}-1` },
        }),
    );
    expect(fulfilled(toggleResults[0]).status).toBeLessThan(500);
    expect(fulfilled(toggleResults[1]).status).toBeLessThan(500);

    const listAfterToggle = (await (await app.inject("/api/todos")).json()) as Array<{
      id: string;
      title: string;
      done: boolean;
    }>;
    const target = listAfterToggle.find((t) => t.id === todoId)!;
    expect(target.done).toBe(true);
  });

  // ─── 2. HTTP Session Concurrent Same-MS Mutations ───────────────────────────

  test("examples/realtime-collab & @sunxjs/http SessionManager: concurrent writes to same session do not lose updates", async () => {
    const backing = new Map<string, SessionRecord>();
    const asyncStore: SessionStore = {
      async get(id) {
        await Bun.sleep(5);
        const rec = backing.get(id);
        return rec ? { data: structuredClone(rec.data), expiresAt: rec.expiresAt } : undefined;
      },
      async set(id, record) {
        await Bun.sleep(5);
        backing.set(id, { data: structuredClone(record.data), expiresAt: record.expiresAt });
      },
      async delete(id) {
        backing.delete(id);
      },
    };

    const SessionCtrl = defineController({ name: "SessionCtrl", path: "/sess" }, (r) => {
      r.post("/init", (ctx) => {
        ctx.session.set("init", true);
        return { id: ctx.session.id };
      });
      r.post("/a", async (ctx) => {
        await Bun.sleep(10);
        ctx.session.set("a", 1);
        return { ok: true };
      });
      r.post("/b", async (ctx) => {
        await Bun.sleep(10);
        ctx.session.set("b", 2);
        return { ok: true };
      });
      r.get("/read", (ctx) => ctx.session.data);
    });

    await using app = await HttpFactory.create(
      defineModule({
        name: "SessionRaceApp",
        imports: [
          HttpModule.forRoot({
            logRoutes: false,
            banner: false,
            session: { store: asyncStore },
          }),
        ],
        providers: [SessionCtrl],
      }),
      { logger: false },
    );
    await app.bootstrap();

    const initRes = await app.inject({ method: "POST", path: "/sess/init" });
    const cookie = initRes.headers.get("set-cookie")!.split(";")[0]!;

    const { results } = await fireTwiceSameMs(
      () => app.inject({ method: "POST", path: "/sess/a", headers: { cookie } }),
      () => app.inject({ method: "POST", path: "/sess/b", headers: { cookie } }),
    );
    expect(fulfilled(results[0]).status).toBe(201);
    expect(fulfilled(results[1]).status).toBe(201);

    const readRes = await app.inject({ method: "GET", path: "/sess/read", headers: { cookie } });
    expect(await readRes.json()).toEqual({ init: true, a: 1, b: 2 });

    // Also verify realtime-collab POST /api/session with same cookie doesn't error
    const { module: rtMod, pubsub } = createRealtimeModule();
    try {
      await using rtApp = await HttpFactory.create(rtMod, { logger: false });
      const s0 = await rtApp.inject({ method: "POST", path: "/api/session" });
      const rtCookie = s0.headers.get("set-cookie")!.split(";")[0]!;
      const { results: rtRes } = await fireTwiceSameMs(
        () => rtApp.inject({ method: "POST", path: "/api/session", headers: { cookie: rtCookie } }),
        () => rtApp.inject({ method: "POST", path: "/api/session", headers: { cookie: rtCookie } }),
      );
      expect(fulfilled(rtRes[0]).status).toBe(201);
      expect(fulfilled(rtRes[1]).status).toBe(201);
    } finally {
      pubsub.close();
    }
  });

  // ─── 3. DevTools Write Endpoint (/api/schedules/:id/trigger) ────────────────

  test("packages/devtools POST /__sunx/api/schedules/:id/trigger: double-click does not run job twice or 500", async () => {
    let customRuns = 0;
    await using app1 = await HttpFactory.create(
      defineModule({
        name: "DevToolsRace1",
        imports: [
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          DevToolsModule.forRoot({
            allowInProduction: true,
            scheduler: {
              list: () => [{ id: "sync-billing" }],
              trigger: async () => {
                customRuns++;
                await Bun.sleep(30);
              },
            },
          }),
        ],
      }),
      { logger: false },
    );
    await app1.bootstrap();

    const { results: rCustom } = await fireTwiceSameMs(
      () => app1.inject({ method: "POST", path: "/__sunx/api/schedules/sync-billing/trigger" }),
      () => app1.inject({ method: "POST", path: "/__sunx/api/schedules/sync-billing/trigger" }),
    );
    const statuses1 = [fulfilled(rCustom[0]).status, fulfilled(rCustom[1]).status].sort();
    expect(customRuns).toBe(1);
    expect(statuses1).toEqual([200, 409]);

    // Real Scheduler with a `once` schedule + missing schedule ID
    let onceRuns = 0;
    const schedMod = ScheduleModule.forRoot({ autoStart: false });
    await using app2 = await HttpFactory.create(
      defineModule({
        name: "DevToolsRace2",
        imports: [
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          schedMod,
        ],
      }),
      { logger: false },
    );
    const scheduler = app2.get(Scheduler);
    scheduler.once("boot-migrate", 60_000, async () => {
      onceRuns++;
      await Bun.sleep(25);
    });

    await using app3 = await HttpFactory.create(
      defineModule({
        name: "DevToolsRace3",
        imports: [
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          DevToolsModule.forRoot({
            allowInProduction: true,
            scheduler: {
              list: () => scheduler.list(),
              trigger: (id) => scheduler.trigger(id),
            },
          }),
        ],
      }),
      { logger: false },
    );
    await app3.bootstrap();

    const { results: rOnce } = await fireTwiceSameMs(
      () => app3.inject({ method: "POST", path: "/__sunx/api/schedules/boot-migrate/trigger" }),
      () => app3.inject({ method: "POST", path: "/__sunx/api/schedules/boot-migrate/trigger" }),
    );
    const statusesOnce = [fulfilled(rOnce[0]).status, fulfilled(rOnce[1]).status].sort();
    expect(onceRuns).toBe(1);
    expect(statusesOnce).toEqual([200, 409]);

    const notFound = await app3.inject({
      method: "POST",
      path: "/__sunx/api/schedules/non-existent/trigger",
    });
    expect(notFound.status).toBe(404);
  });

  // ─── 4. MCP Session + Same-ID Concurrent Duplicate Call ─────────────────────

  test("packages/mcp POST /mcp: concurrent duplicate tools/call with same session + JSON-RPC id runs once", async () => {
    let executions = 0;
    const BillingMcp = defineMcpServer({ name: "BillingMcp" }, (b) => {
      b.tool("charge_card", { description: "Charge a card" }, async () => {
        executions++;
        await Bun.sleep(20);
        return { charged: true, attempt: executions };
      });
    });

    await using app = await HttpFactory.create(
      defineModule({
        name: "McpRaceApp",
        imports: [
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          McpModule.forRoot({
            path: "/mcp",
            serverInfo: { name: "billing", version: "1.0.0" },
            servers: [BillingMcp],
          }),
        ],
        providers: [BillingMcp],
      }),
      { logger: false },
    );
    await app.bootstrap();

    const req = {
      method: "POST" as const,
      path: "/mcp",
      headers: { "mcp-session-id": "mcp-sess-dup-1" },
      json: {
        jsonrpc: "2.0",
        id: "call-42",
        method: "tools/call",
        params: { name: "charge_card", arguments: {} },
      },
    };

    const { results } = await fireTwiceSameMs(
      () => app.inject(req),
      () => app.inject(req),
    );
    const r1 = fulfilled(results[0]);
    const r2 = fulfilled(results[1]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(executions).toBe(1);
    expect(await r1.json()).toEqual(await r2.json());
  });

  // ─── 5. Webhook Middleware Replay Protection ────────────────────────────────

  test("middlewares/webhook: replaying identical signed webhook in same ms executes handler only once (all presets)", async () => {
    const fixedNowMs = 1_780_000_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    for (const preset of ["hmac", "standard", "stripe", "github"] as const) {
      const secret =
        preset === "standard"
          ? `whsec_${Buffer.from("standard-webhooks-32-byte-secret!").toString("base64")}`
          : "whsec_test_secret_2026";
      let handlerCalls = 0;
      const HookCtrl = defineController({ name: `Hook_${preset}`, path: "/hooks" }, (r) => {
        r.post("/events", async () => {
          handlerCalls++;
          await Bun.sleep(15);
          return { processed: handlerCalls };
        });
      });

      await using app = await HttpFactory.create(
        defineModule({
          name: `WebhookReplay_${preset}`,
          imports: [
            HttpModule.forRoot({
              logRoutes: false,
              banner: false,
              session: false,
              middleware: [webhook({ secret, preset, now: () => fixedNowMs })],
            }),
          ],
          providers: [HookCtrl],
        }),
        { logger: false },
      );
      await app.bootstrap();

      const rawBody = JSON.stringify({ event: "payment.succeeded", id: `evt_${preset}_1` });
      const signed = signWebhookPayload({
        secret,
        preset,
        payload: rawBody,
        timestamp: fixedNowSec,
        id: `msg_${preset}_1`,
      });

      const makeReq = () =>
        app.inject({
          method: "POST",
          path: "/hooks/events",
          headers: { "content-type": "application/json", ...signed.headers },
          body: rawBody,
        });

      // Concurrent same-millisecond webhook replay
      const { results } = await fireTwiceSameMs(makeReq, makeReq);
      const statuses = [fulfilled(results[0]).status, fulfilled(results[1]).status].sort();
      expect(handlerCalls).toBe(1);
      expect(statuses).toEqual([201, 409]);

      // Sequential replay within tolerance window must ALSO be rejected
      const third = await makeReq();
      expect(third.status).toBe(409);
      expect(handlerCalls).toBe(1);
    }
  });

  test("middlewares/webhook: failed webhook handler releases replay lock so provider retry succeeds", async () => {
    const fixedNowMs = 1_780_000_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    const secret = "whsec_retry_2026";
    let attempts = 0;

    const HookCtrl = defineController({ name: "RetryHook", path: "/hooks" }, (r) => {
      r.post("/events", () => {
        attempts++;
        if (attempts === 1) throw new Error("transient DB outage");
        return { ok: true, attempts };
      });
    });

    await using app = await HttpFactory.create(
      defineModule({
        name: "WebhookRetryApp",
        imports: [
          HttpModule.forRoot({
            logRoutes: false,
            banner: false,
            session: false,
            middleware: [webhook({ secret, preset: "stripe", now: () => fixedNowMs })],
          }),
        ],
        providers: [HookCtrl],
      }),
      { logger: false },
    );
    await app.bootstrap();

    const rawBody = '{"event":"invoice.paid"}';
    const signed = signWebhookPayload({
      secret,
      preset: "stripe",
      payload: rawBody,
      timestamp: fixedNowSec,
    });
    const send = () =>
      app.inject({
        method: "POST",
        path: "/hooks/events",
        headers: { "content-type": "application/json", ...signed.headers },
        body: rawBody,
      });

    expect((await send()).status).toBe(500);
    const retry = await send();
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual({ ok: true, attempts: 2 });
  });

  // ─── 6. Outbound Email Webhook Transport Retry Idempotency Key ──────────────

  test("packages/email WebhookEmailTransport: retries carry consistent Idempotency-Key header", async () => {
    const seenKeys: Array<string | null> = [];
    let calls = 0;
    const transport = new WebhookEmailTransport({
      url: "https://mail-hook.internal/send",
      fetch: async (_url, init) => {
        calls++;
        const headers = new Headers(init?.headers);
        seenKeys.push(headers.get("idempotency-key"));
        if (calls === 1) {
          return new Response("temporary overload", { status: 503 });
        }
        return new Response(JSON.stringify({ id: "msg-ok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await using mailer = createMailer({
      transport,
      from: "noreply@sunx.dev",
      retry: { maxAttempts: 2, delay: 1, jitter: false },
      logger: createLogger({ level: "silent" }),
    });

    const res = await mailer.send({
      to: "user@example.com",
      subject: "Receipt",
      text: "Paid",
    });
    expect(res.id).toBe("msg-ok-1");
    expect(calls).toBe(2);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[0]).toBe(seenKeys[1]);
  });

  // ─── 7. @sunxjs/idempotency Middleware Same-MS Race ─────────────────────────

  test("packages/idempotency: @Idempotent with service-level onConflict:'wait' executes once and replays cleanly", async () => {
    let charges = 0;

    @Controller("/payments")
    class PaymentsController {
      @Post("/charge")
      @Idempotent({ ttl: 60_000 })
      async charge(ctx: HttpContext) {
        charges++;
        const body = (await ctx.req.json()) as { amount: number };
        await Bun.sleep(20);
        return { chargeId: `chg_${charges}`, amount: body.amount };
      }
    }

    await using app = await HttpFactory.create(
      defineModule({
        name: "IdemWaitApp",
        imports: [
          IdempotencyModule.forRoot({
            store: new MemoryIdempotencyStore(),
            onConflict: "wait",
            waitTimeout: 2_000,
            pollInterval: 10,
          }),
          HttpModule.forRoot({
            logRoutes: false,
            banner: false,
            session: false,
            middleware: [IdempotencyMiddleware],
          }),
        ],
        providers: [PaymentsController],
      }),
      { logger: false },
    );
    await app.bootstrap();

    const makeReq = () =>
      app.inject({
        method: "POST",
        path: "/payments/charge",
        headers: { "idempotency-key": "pay-same-ms-1" },
        json: { amount: 4900 },
      });

    const { results } = await fireTwiceSameMs(makeReq, makeReq);
    const r1 = fulfilled(results[0]);
    const r2 = fulfilled(results[1]);
    expect(charges).toBe(1);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(await r1.json()).toEqual({ chargeId: "chg_1", amount: 4900 });
    expect(await r2.json()).toEqual({ chargeId: "chg_1", amount: 4900 });
    const replayedHeaders = [
      r1.headers.get("idempotency-replayed"),
      r2.headers.get("idempotency-replayed"),
    ].sort();
    expect(replayedHeaders).toEqual([null, "true"]);
  });

  // ─── 8. @sunxjs/auth Same-MS Concurrent Writes ──────────────────────────────

  test("packages/auth: kickout, kickoutSession, logoutAll, and updateSessionData fired twice in same ms", async () => {
    const events = createEventBus();
    const kickedEvents: string[] = [];
    const loggedOutEvents: string[] = [];
    events.on(AUTH_EVENTS.SessionKicked, (p: { sessionId: string }) => {
      kickedEvents.push(p.sessionId);
    });
    events.on(AUTH_EVENTS.SessionLoggedOut, (p: { sessionId: string }) => {
      loggedOutEvents.push(p.sessionId);
    });

    // Use async CacheAuthStore so await boundaries expose real concurrency races
    const rawCache = await createCache({ store: new MemoryStore() });
    const asyncStore = new CacheAuthStore({ cache: rawCache });
    const appAuth = defineAuth<{
      realm: "app";
      subjectId: string;
      device: string;
      role: string;
      data: { role?: string; theme?: string; count: number };
    }>({ realm: "app" });

    await using auth = new AuthService({
      auth: appAuth,
      store: asyncStore,
      eventBus: events,
      concurrency: { policy: "allow" },
    });

    // 8a. Concurrent updateSessionData (must NOT lose updates!)
    const loginA = await auth.login("user-update", { data: { count: 0 } });
    const { results: updResults } = await fireTwiceSameMs(
      () =>
        auth.updateSessionData(loginA.session.sessionId, (d) => ({
          ...d,
          role: "admin",
          count: d.count + 1,
        })),
      () =>
        auth.updateSessionData(loginA.session.sessionId, (d) => ({
          ...d,
          theme: "dark",
          count: d.count + 1,
        })),
    );
    expect(fulfilled(updResults[0])).toBeDefined();
    expect(fulfilled(updResults[1])).toBeDefined();
    const afterUpdate = await auth.getSession(loginA.session.sessionId);
    expect(afterUpdate?.data).toEqual({ role: "admin", theme: "dark", count: 2 });

    // 8b. Concurrent kickoutSession (must kick once, return [false, true], emit 1 event)
    const loginB = await auth.login("user-kick-one", { data: { count: 0 } });
    const { results: kickOneRes } = await fireTwiceSameMs(
      () => auth.kickoutSession(loginB.session.sessionId),
      () => auth.kickoutSession(loginB.session.sessionId),
    );
    expect([fulfilled(kickOneRes[0]), fulfilled(kickOneRes[1])].sort()).toEqual([false, true]);
    expect(kickedEvents.filter((id) => id === loginB.session.sessionId)).toHaveLength(1);

    // 8c. Concurrent kickout(subjectId) (must kick once, total count === 1, emit 1 event)
    const loginC = await auth.login("user-kick-all", { data: { count: 0 } });
    const { results: kickAllRes } = await fireTwiceSameMs(
      () => auth.kickout("user-kick-all"),
      () => auth.kickout("user-kick-all"),
    );
    expect(fulfilled(kickAllRes[0]) + fulfilled(kickAllRes[1])).toBe(1);
    expect(kickedEvents.filter((id) => id === loginC.session.sessionId)).toHaveLength(1);

    // 8d. Concurrent logoutAll(subjectId) (total count === 1, emit 1 event)
    const loginD = await auth.login("user-logout-all", { data: { count: 0 } });
    const { results: logoutAllRes } = await fireTwiceSameMs(
      () => auth.logoutAll("user-logout-all"),
      () => auth.logoutAll("user-logout-all"),
    );
    expect(fulfilled(logoutAllRes[0]) + fulfilled(logoutAllRes[1])).toBe(1);
    expect(loggedOutEvents.filter((id) => id === loginD.session.sessionId)).toHaveLength(1);

    // 8e. Concurrent login with replace-all on MemoryAuthStore
    await using authStrict = new AuthService({
      auth: appAuth,
      store: new MemoryAuthStore(),
      concurrency: { policy: "replace-all" },
    });
    const { results: loginRes } = await fireTwiceSameMs(
      () => authStrict.login("user-single", { data: { count: 1 } }),
      () => authStrict.login("user-single", { data: { count: 2 } }),
    );
    expect(fulfilled(loginRes[0]).token).toBeTruthy();
    expect(fulfilled(loginRes[1]).token).toBeTruthy();
    expect((await authStrict.listSessions("user-single")).length).toBe(1);

    await rawCache.close();
  });

  // ─── 9. @sunxjs/queue Jobs: Same-MS Enqueue & Dead-Letter Replay ────────────

  test("packages/queue MemoryQueueDriver: same-ms duplicate enqueue & replayDeadLetter execute once", async () => {
    const driver = new MemoryQueueDriver();
    const app = createApp(
      defineModule({
        name: "QueueMemoryRace",
        imports: [QueueModule.forRoot({ driver, autoStart: true })],
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    await app.init();
    await app.start();

    try {
      const qm = app.get(QueueManager);
      let processed = 0;
      let failJob = false;

      qm.registerWorker(
        "orders",
        async () => {
          processed++;
          await Bun.sleep(10);
          if (failJob) throw new Error("boom");
        },
        { concurrency: 4, maxAttempts: 1 },
      );

      const q = qm.queue("orders");
      const { results } = await fireTwiceSameMs(
        () => q.enqueue("charge", { id: 1 }, { jobId: "charge-1" }),
        () => q.enqueue("charge", { id: 1 }, { jobId: "charge-1" }),
      );
      const e1 = fulfilled(results[0]);
      const e2 = fulfilled(results[1]);
      expect([e1.deduplicated, e2.deduplicated].sort()).toEqual([false, true]);
      await Bun.sleep(40);
      expect(processed).toBe(1);

      // Force one job into DLQ, then replayDeadLetter twice in the same ms
      failJob = true;
      const bad = await q.enqueue("charge", { id: 2 }, { jobId: "charge-bad" });
      await Bun.sleep(40);
      expect((await q.listDeadLetters()).length).toBe(1);

      failJob = false;
      processed = 0;
      const { results: dlqRes } = await fireTwiceSameMs(
        () => q.replayDeadLetter(bad.id),
        () => q.replayDeadLetter(bad.id),
      );
      expect([fulfilled(dlqRes[0]), fulfilled(dlqRes[1])].sort()).toEqual([false, true]);
      await Bun.sleep(40);
      expect(processed).toBe(1);
    } finally {
      await app.close();
    }
  });

  test("packages/queue RedisQueueDriver: same-ms replayDeadLetter is atomic and never replays twice", async () => {
    const fake = createAsyncFakeRedis();
    const driver = new RedisQueueDriver({ client: fake.client });

    try {
      const queue = "invoices";
      const jobId = "dlq-job-1";
      const dlqKey = `sunx:queue:${queue}:dlq`;
      const dlqIndexKey = `sunx:queue:${queue}:dlq:index`;
      const streamKey = `sunx:queue:${queue}:stream`;

      const record = {
        id: jobId,
        queue,
        name: "send-invoice",
        payload: JSON.stringify({ invoiceId: "inv_1" }),
        headers: {},
        attempts: 3,
        maxAttempts: 3,
        reason: "timeout",
        failedAt: Date.now() - 1000,
        createdAt: Date.now() - 5000,
      };
      const entryId = (await fake.client.send("XADD", [
        dlqKey,
        "*",
        "jobId",
        jobId,
        "record",
        JSON.stringify(record),
      ])) as string;
      await fake.client.send("HSET", [dlqIndexKey, jobId, entryId]);

      const { results } = await fireTwiceSameMs(
        () => driver.replayDeadLetter(queue, jobId),
        () => driver.replayDeadLetter(queue, jobId),
      );
      const outcomes = [fulfilled(results[0]), fulfilled(results[1])].sort();
      expect(outcomes).toEqual([false, true]);
      expect((fake.streams.get(streamKey) ?? []).length).toBe(1);
    } finally {
      await driver.close();
    }
  });

  // ─── 10. @sunxjs/schedule Jobs & Distributed Locks ──────────────────────────

  test("packages/schedule: same-ms trigger respects skip, MemoryScheduleLock, RedisScheduleLock, and does not poison skipped once tasks", async () => {
    const fake = createAsyncFakeRedis();
    const memLock = new MemoryScheduleLock({ ttlMs: 5_000 });
    const redisLock = new RedisScheduleLock(fake.client, { ttlMs: 5_000, renewIntervalMs: 0 });

    const app = createApp(
      defineModule({
        name: "ScheduleRaceApp",
        imports: [ScheduleModule.forRoot({ autoStart: false })],
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    await app.init();

    try {
      const scheduler = app.get(Scheduler);

      // 10a. overlap: "skip"
      let skipRuns = 0;
      scheduler.cron(
        "job-skip",
        "0 * * * *",
        async () => {
          skipRuns++;
          await Bun.sleep(25);
        },
        { overlap: "skip" },
      );
      const { results: rSkip } = await fireTwiceSameMs(
        () => scheduler.trigger("job-skip"),
        () => scheduler.trigger("job-skip"),
      );
      expect(skipRuns).toBe(1);
      expect([fulfilled(rSkip[0]).status, fulfilled(rSkip[1]).status].sort()).toEqual([
        "skipped",
        "succeeded",
      ]);

      // 10b. overlap: "allow" + MemoryScheduleLock
      let memRuns = 0;
      scheduler.cron(
        "job-mem-lock",
        "0 * * * *",
        async () => {
          memRuns++;
          await Bun.sleep(25);
        },
        { overlap: "allow", maxConcurrent: 4, lock: memLock },
      );
      const { results: rMem } = await fireTwiceSameMs(
        () => scheduler.trigger("job-mem-lock"),
        () => scheduler.trigger("job-mem-lock"),
      );
      expect(memRuns).toBe(1);
      expect([fulfilled(rMem[0]).status, fulfilled(rMem[1]).status].sort()).toEqual([
        "skipped",
        "succeeded",
      ]);

      // 10c. overlap: "allow" + RedisScheduleLock
      let redisRuns = 0;
      scheduler.cron(
        "job-redis-lock",
        "0 * * * *",
        async () => {
          redisRuns++;
          await Bun.sleep(25);
        },
        { overlap: "allow", maxConcurrent: 4, lock: redisLock },
      );
      const { results: rRedis } = await fireTwiceSameMs(
        () => scheduler.trigger("job-redis-lock"),
        () => scheduler.trigger("job-redis-lock"),
      );
      expect(redisRuns).toBe(1);
      expect([fulfilled(rRedis[0]).status, fulfilled(rRedis[1]).status].sort()).toEqual([
        "skipped",
        "succeeded",
      ]);

      // 10d. `once` task whose first trigger is skipped due to held lock must NOT be permanently poisoned
      let held = true;
      let onceRuns = 0;
      scheduler.once(
        "job-once-lock",
        60_000,
        async () => {
          onceRuns++;
        },
        {
          lock: {
            acquire: () => (held ? null : { release: () => {} }),
          },
        },
      );
      const skipped = await scheduler.trigger("job-once-lock");
      expect(skipped.status).toBe("skipped");
      expect(onceRuns).toBe(0);

      // Once the lock is free, triggering the once task must still succeed!
      held = false;
      const ran = await scheduler.trigger("job-once-lock");
      expect(ran.status).toBe("succeeded");
      expect(onceRuns).toBe(1);
    } finally {
      await app.close();
    }
  });

  // ─── 11. @sunxjs/storage LocalStorageDriver & @sunxjs/cache Singleflight ────

  test("packages/storage LocalStorageDriver: same-ms concurrent put() to same key succeeds cleanly without EPERM or temp leaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sunx-storage-race-"));
    const driver = new LocalStorageDriver({ root: dir });
    try {
      const payloadA = JSON.stringify({ rev: "A", data: "x".repeat(4096) });
      const payloadB = JSON.stringify({ rev: "B", data: "y".repeat(4096) });

      for (let round = 0; round < 5; round++) {
        const { results } = await fireTwiceSameMs(
          () =>
            driver.put("reports/daily.json", payloadA, {
              contentType: "application/json",
              customMetadata: { rev: "A" },
            }),
          () =>
            driver.put("reports/daily.json", payloadB, {
              contentType: "application/json",
              customMetadata: { rev: "B" },
            }),
        );
        expect(results[0].status).toBe("fulfilled");
        expect(results[1].status).toBe("fulfilled");
      }

      const stored = await driver.get("reports/daily.json");
      expect(stored).toBeDefined();
      const text = await new Response(stored!.body).text();
      const parsed = JSON.parse(text) as { rev: string };
      expect(["A", "B"]).toContain(parsed.rev);

      // No leftover .sunx-tmp-* files
      const files = readdirSync(join(dir, "reports"));
      expect(files.filter((f) => f.startsWith(".sunx-tmp-"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("packages/cache: same-ms concurrent getOrSet() singleflight runs loader only once", async () => {
    const cache = await createCache({ store: new MemoryStore() });
    try {
      let loads = 0;
      const loader = async () => {
        loads++;
        await Bun.sleep(20);
        return { computed: loads };
      };

      const { results } = await fireTwiceSameMs(
        () => cache.getOrSet("report:1", loader, { ttl: 10_000 }),
        () => cache.getOrSet("report:1", loader, { ttl: 10_000 }),
      );
      expect(loads).toBe(1);
      expect(fulfilled(results[0])).toEqual({ computed: 1 });
      expect(fulfilled(results[1])).toEqual({ computed: 1 });
    } finally {
      await cache.close();
    }
  });
});
