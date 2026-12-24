// Run standalone with Bun. SOAK_SECONDS controls the load window, not reprobe/drain.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  defineController,
  HttpFactory,
  HttpModule,
  OnClose,
  OnMessage,
  OnOpen,
  type SocketContext,
  SseStream,
  WebSocket as Endpoint,
} from "../../packages/http/index.ts";

const { defineModule, createLogger } = await import(
  Bun.resolveSync("@sunxjs/core", resolve(import.meta.dir, "../../packages/http"))
);
const seconds = Number(process.env.SOAK_SECONDS ?? 600);
assert.ok(Number.isSafeInteger(seconds) && seconds > 0, "SOAK_SECONDS must be a positive integer");
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";
const lanes = 8,
  pauseMs = 50,
  mixedEvery = 4,
  deadlineMs = 6000;
const now = () => performance.now();
const out = (event: string, data: object) => console.log(event, JSON.stringify(data));

async function bounded<T>(task: Promise<T>, phase: string) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(Error(`${phase} deadline`)), deadlineMs);
  try {
    return await Promise.race([task, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// Fixed 0.1 ms buckets: the measurement itself must not retain one sample per request.
class Latency {
  count = 0;
  bins = new Uint32Array(deadlineMs * 10 + 1);
  add(ms: number) {
    const i = Math.ceil(ms * 10);
    assert.ok(i < this.bins.length, "operation exceeded deadline");
    this.bins[i] = this.bins[i]! + 1;
    this.count++;
  }
  percentile(p: number) {
    let left = Math.ceil(this.count * p);
    for (let i = 0; i < this.bins.length; i++) if ((left -= this.bins[i]!) <= 0) return i / 10;
  }
  report(ms: number) {
    return {
      success: this.count,
      opsPerSec: +((this.count * 1000) / ms).toFixed(2),
      p95Ms: this.percentile(0.95),
      p99Ms: this.percentile(0.99),
    };
  }
}
const total = new Latency();
const stats = {
  write: new Latency(),
  read: new Latency(),
  httpAbort: new Latency(),
  sseAbort: new Latency(),
  sseSlow: new Latency(),
  ws: new Latency(),
};
async function measure(kind: keyof typeof stats, task: () => Promise<void>) {
  const start = now();
  await task();
  const ms = now() - start;
  stats[kind].add(ms);
  total.add(ms);
}

const counts = {
  scopes: 0,
  disposed: 0,
  wsOpened: 0,
  wsClosed: 0,
  streams: 0,
  streamsClosed: 0,
  httpAborted: 0,
};
const scoped = {
  provide: "lease",
  scope: "scoped",
  useFactory() {
    counts.scopes++;
    return {
      dispose() {
        counts.disposed++;
      },
    };
  },
};
@Endpoint("/ws")
class Echo {
  static inject = [] as const;
  @OnOpen() open() {
    counts.wsOpened++;
  }
  @OnMessage() async echo(ctx: SocketContext, value: string) {
    await ctx.scope.resolve("lease");
    ctx.send(`echo:${value}`);
  }
  @OnClose() close() {
    counts.wsClosed++;
  }
}

const gate = () => Promise.withResolvers<void>();
let entered = gate(),
  release = gate();
const payload = "x".repeat(8192);
async function* frames() {
  for (let i = 0; i < 4; i++) {
    yield { data: `${i}:${payload}` };
    await Bun.sleep(5);
  }
}

let unexpectedErrors = 0;
async function run() {
  using db = new Database(":memory:");
  // Reuse one row per lane, so database growth cannot masquerade as an HTTP leak.
  db.run(
    "CREATE TABLE probe(slot INTEGER PRIMARY KEY, value TEXT NOT NULL, writes INTEGER DEFAULT 1)",
  );
  const write = db.query(`INSERT INTO probe(slot,value) VALUES (?,?)
    ON CONFLICT(slot) DO UPDATE SET value=excluded.value, writes=writes+1`);
  const read = db.query<{ value: string }, [number]>("SELECT value FROM probe WHERE slot=?");
  const routes = defineController((r) => {
    r.post("/row/:slot", async (ctx) => {
      await ctx.scope.resolve("lease");
      const value = await ctx.request.text();
      assert.equal(write.run(Number(ctx.params.slot), value).changes, 1);
      return value;
    });
    r.get("/row/:slot", async (ctx) => {
      await ctx.scope.resolve("lease");
      return read.get(Number(ctx.params.slot))!.value;
    });
    r.get("/hold", async (ctx) => {
      await ctx.scope.resolve("lease");
      ctx.onAbort(() => {
        counts.httpAborted++;
        release.resolve();
      });
      entered.resolve();
      await release.promise;
      return "finished";
    });
    r.sse("/events/:mode", async (ctx) => {
      await ctx.scope.resolve("lease");
      const slow = ctx.params.mode === "slow";
      const stream = slow ? SseStream.from(frames()) : new SseStream();
      counts.streams++;
      stream.onClose(() => {
        counts.streamsClosed++;
      });
      if (!slow) stream.send({ data: "ready" });
      return stream;
    });
  });
  const http = HttpModule.forRoot({
    server: { hostname: "127.0.0.1", port: 0 },
    shutdown: { drainDelay: 250, timeout: 4000 },
  });
  const logger = createLogger({
    level: "error",
    console: {
      debug: console.debug,
      info: console.info,
      warn: console.warn,
      error(...args: unknown[]) {
        unexpectedErrors++;
        console.error(...args);
      },
    },
  });
  const app = await HttpFactory.create(
    defineModule({ imports: [http], providers: [routes, Echo, scoped] }),
    { logger, banner: false },
  );
  const server = app.server;
  const sockets = new Set<WebSocket>();
  let batch = new AbortController();
  let interrupted = false;
  function interrupt() {
    interrupted = true;
    release.resolve();
    batch.abort();
    for (const ws of sockets) ws.terminate();
  }
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    await app.listen();
    const base = new URL(server.url!);
    assert.equal(base.hostname, "127.0.0.1");
    out("start", {
      bun: Bun.version,
      platform: process.platform,
      url: base.href,
      seconds,
      lanes,
      pauseMs,
      mixedEvery,
    });
    const request = (path: string, init: RequestInit = {}) => {
      const signal = init.signal ? AbortSignal.any([batch.signal, init.signal]) : batch.signal;
      return fetch(new URL(path, base), { ...init, redirect: "error", signal });
    };
    async function check(path: string, expected: string, init?: RequestInit) {
      const response = await request(path, init);
      const text = await response.text();
      const status = init?.method === "POST" ? 201 : 200;
      assert.equal(response.status, status, `${path}: ${response.status} ${text}`);
      assert.equal(text, expected, path);
    }
    async function abortHttp() {
      entered = gate();
      release = gate();
      const ac = new AbortController();
      const before = counts.httpAborted;
      try {
        await Promise.all([
          assert.rejects(request("/hold", { signal: ac.signal }), { name: "AbortError" }),
          entered.promise.then(() => ac.abort()),
          release.promise,
        ]);
        assert.equal(counts.httpAborted, before + 1);
      } finally {
        ac.abort();
      }
    }
    async function events(mode: string, signal = batch.signal) {
      const res = await request(`/events/${mode}`, { signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (mode !== "slow" && text.includes("data: ready\n\n")) return reader;
        await Bun.sleep(18);
      }
      assert.equal(mode, "slow", "premature SSE EOF");
      assert.deepEqual(
        text.split("\n").filter((line) => line.startsWith("data:")),
        Array.from({ length: 4 }, (_, i) => `data: ${i}:${payload}`),
      );
      return reader;
    }
    async function abortStream() {
      const ac = new AbortController();
      try {
        const reader = await events("abort", ac.signal);
        ac.abort();
        await reader.cancel().catch((error) => assert.equal(error.name, "AbortError"));
      } finally {
        ac.abort();
      }
    }
    async function socket(id: string) {
      const ws = new WebSocket(`ws://127.0.0.1:${base.port}/ws`);
      sockets.add(ws);
      const reply = Promise.withResolvers<string>();
      const closed = Promise.withResolvers<number>();
      ws.onopen = () => ws.send(id);
      ws.onmessage = (event) => reply.resolve(String(event.data));
      ws.onerror = () => reply.reject(Error("WebSocket error"));
      ws.onclose = (event) => {
        sockets.delete(ws);
        closed.resolve(event.code);
        reply.reject(Error(`early WebSocket close ${event.code}`));
      };
      assert.equal(await reply.promise, `echo:${id}`);
      return { ws, closed: closed.promise };
    }
    async function echo(id: string) {
      const { ws, closed } = await socket(id);
      ws.close(1000);
      assert.equal(await closed, 1000);
    }
    function live() {
      return {
        requests: server.activeRequests,
        scopes: counts.scopes - counts.disposed,
        ws: counts.wsOpened - counts.wsClosed,
        clients: sockets.size,
        streams: counts.streams - counts.streamsClosed,
      };
    }
    async function idle() {
      const until = now() + 1500;
      while (Object.values(live()).some((n) => n !== 0) && now() < until) await Bun.sleep(5);
      assert.deepEqual(live(), { requests: 0, scopes: 0, ws: 0, clients: 0, streams: 0 });
      assert.equal(unexpectedErrors, 0, "framework error");
      assert.ok(!interrupted, "interrupted");
    }
    function sample(phase: string, elapsedMs: number) {
      const before = process.memoryUsage();
      Bun.gc(true);
      const after = process.memoryUsage();
      out("memory", {
        phase,
        elapsedMs: Math.round(elapsedMs),
        success: total.count,
        rss: before.rss,
        heapUsed: before.heapUsed,
        gcRss: after.rss,
        gcHeapUsed: after.heapUsed,
        ...counts,
        live: live(),
        unexpectedErrors,
      });
    }
    sample("baseline", 0);
    const start = now();
    let batches = 0,
      nextSample = 60000;
    do {
      batch = new AbortController();
      const jobs = Array.from({ length: lanes }, async (_, slot) => {
        const path = `/row/${slot}`,
          value = `${batches}:${slot}`;
        await measure("write", () => check(path, value, { method: "POST", body: value }));
        await measure("read", () => check(path, value));
      });
      if (batches % mixedEvery === 0)
        jobs.push(
          measure("httpAbort", abortHttp),
          measure("sseAbort", abortStream),
          measure("sseSlow", async () => {
            await events("slow");
          }),
          measure("ws", () => echo(String(batches))),
        );
      await bounded(Promise.all(jobs), `batch ${batches}`);
      batches++;
      await Bun.sleep(pauseMs);
      await idle();
      if (now() - start >= nextSample) {
        sample("minute", now() - start);
        nextSample += 60000;
      }
    } while (now() - start < seconds * 1000);
    const ms = now() - start;
    sample("loaded", ms);
    const mixed = Math.ceil(batches / mixedEvery);
    assert.equal(total.count, batches * lanes * 2 + mixed * 4);
    assert.equal(counts.scopes, total.count);
    assert.equal(counts.streams, mixed * 2);
    assert.equal(counts.wsOpened, mixed);
    assert.equal(counts.httpAborted, mixed);
    assert.deepEqual(db.query("SELECT count(*) AS slots, sum(writes) AS writes FROM probe").get(), {
      slots: lanes,
      writes: batches * lanes,
    });
    out("load", {
      batches,
      elapsedMs: Math.round(ms),
      ...total.report(ms),
      unexpectedErrors,
      byKind: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, v.report(ms)])),
    });

    // Keep control probes outside the timed distribution.
    await bounded(
      Promise.all([check("/row/0", `${batches - 1}:0`), abortStream(), echo("reprobe")]),
      "reprobe",
    );
    await idle();
    out("reprobe", { httpSqlite: true, sse: true, ws: true, live: live() });
    const [reader, peer] = await bounded(
      Promise.all([events("drain"), socket("drain")]),
      "connect",
    );
    entered = gate();
    release = gate();
    const drain = async () => {
      await entered.promise;
      out("draining", live());
      assert.deepEqual(live(), { requests: 1, scopes: 3, ws: 1, clients: 1, streams: 1 });
      const stopping = app.drain();
      const refused = request("/row/0")
        .then(async (res) => {
          await res.text();
          assert.equal(res.status, 503);
        })
        .finally(() => release.resolve());
      await Promise.all([
        stopping,
        refused,
        reader.read().then((end) => assert.ok(end.done)),
        peer.closed.then((code) => assert.equal(code, 1001)),
      ]);
    };
    await bounded(Promise.all([check("/hold", "finished"), drain()]), "drain");
    assert.equal(server.state, "stopped");
    await idle();
    await bounded(app.close(), "close");
    assert.equal(app.state, "stopped");
    await idle();
    assert.equal(counts.scopes, total.count + 6);
    assert.equal(counts.wsClosed, mixed + 2);
    assert.equal(counts.streamsClosed, mixed * 2 + 2);
    assert.equal(counts.httpAborted, mixed);
    sample("closed", now() - start);
    out("done", {
      app: app.state,
      server: server.state,
      inFlightCompleted: true,
      refused: 503,
      sseEof: true,
      wsClose: 1001,
      unexpectedErrors,
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    interrupt();
    await bounded(app.close(), "cleanup");
  }
}

try {
  await run();
} catch (error) {
  out("failed", { success: total.count, unexpectedErrors: unexpectedErrors || 1, ...counts });
  console.error(error);
  process.exit(1);
}
