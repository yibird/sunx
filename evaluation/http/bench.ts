import assert from "node:assert/strict";
import { cpus, release } from "node:os";
import { heapStats } from "bun:jsc";
import { z } from "zod";

const host = "127.0.0.1";
const settings = { hostname: host, port: 0 };
const peers = ["bun", "sunx", "hono", "elysia", "fastify"];
const directory = new Map([["42", { id: "42", name: "Ada", locale: "zh" }]]);
const query = z.object({ lang: z.enum(["zh", "en"]) });
const payload = z.object({ name: z.string().min(1) });
const lookup = (id: string, lang: string) => {
  const user = directory.get(id);
  assert(user);
  return {
    data: { id: user.id, name: user.name, localized: user.locale === query.parse({ lang }).lang },
  };
};
const body = '{"name":"Ada"}';
const expected: Record<string, string> = {
  "/text": "ok",
  "/json": '{"ok":true}',
  "/p/42": '{"id":"42"}',
  "/q?q=book": '{"q":"book"}',
  "/post": body,
  "/directory/42?lang=zh": '{"data":{"id":"42","name":"Ada","localized":true}}',
  "/validate": body,
  "/mw1": '{"ok":true}',
  "/mw3": '{"ok":true}',
  "/sync3": '{"ok":true}',
  "/error": '{"statusCode":409,"message":"conflict"}',
  "/item/499": '{"n":499}',
};
const common = Object.keys(expected).slice(0, 6);
const isPost = (path: string) => path === "/post" || path === "/validate";
const round = (value: number) => +value.toFixed(4);
function memory() {
  const { heapUsed, rss } = process.memoryUsage();
  return [round(heapUsed / 1048576), round(rss / 1048576)];
}
async function start(side: string, extra: boolean) {
  if (side === "sunx") {
    const { defineController, HttpModule, HttpFactory, HttpError } = await import("@sunxjs/http");
    const Routes = defineController("/", (r) => {
      r.get("/text", () => "ok");
      r.get("/json", () => ({ ok: true }));
      r.get("/p/:id", (c) => ({ id: c.params.id }));
      r.get("/q", (c) => ({ q: c.query.get("q") }));
      r.post("/post", { status: 200 }, async (c) => ({
        name: ((await c.req.json()) as { name: string }).name,
      }));
      r.get("/directory/:id", (c) => lookup(c.params.id, c.query.get("lang")!));
      if (!extra) return;
      r.post("/validate", { body: payload, status: 200 }, (c) => c.body);
      for (const [path, depth] of [
        ["/mw1", 1],
        ["/mw3", 3],
        ["/sync3", 3],
      ] as const) {
        const middleware = Array.from(
          { length: depth },
          (_, i): import("@sunxjs/http").RegisteredMiddleware => {
            const decorate = (res: Response) => {
              res.headers.set(`x-layer-${i}`, "yes");
              return res;
            };
            if (path === "/sync3")
              return {
                sync: true,
                handle(_ctx, next) {
                  const res = next();
                  return res instanceof Response ? decorate(res) : res.then(decorate);
                },
              };
            return {
              async handle(_ctx, next) {
                return decorate(await next());
              },
            };
          },
        );
        r.get(path, { middleware }, () => ({ ok: true }));
      }
      r.get("/error", () => {
        throw new HttpError(409, "conflict");
      });
      for (let n = 0; n < 500; n++) r.get(`/item/${n}`, () => ({ n }));
    });
    const app = await HttpFactory.create(
      { providers: [Routes], imports: [HttpModule.forRoot({ server: settings })] },
      { logger: false },
    );
    const url = (await app.listen()).url!;
    return { url, stop: () => app.close(), app };
  }
  if (side === "bun") {
    const server = Bun.serve({
      ...settings,
      routes: {
        "/text": () => new Response("ok"),
        "/json": () => Response.json({ ok: true }),
        "/p/:id": (c) => Response.json({ id: c.params.id }),
        "/q": (c) => Response.json({ q: new URL(c.url).searchParams.get("q") }),
        "/post": {
          POST: async (c) => Response.json({ name: ((await c.json()) as { name: string }).name }),
        },
        "/directory/:id": (c) =>
          Response.json(lookup(c.params.id, new URL(c.url).searchParams.get("lang")!)),
      },
    });
    return { url: server.url, stop: () => server.stop(true) };
  }
  if (side === "hono") {
    const { Hono } = await import("hono");
    const a = new Hono();
    a.get("/text", (c) => c.text("ok"));
    a.get("/json", (c) => c.json({ ok: true }));
    a.get("/p/:id", (c) => c.json({ id: c.req.param("id") }));
    a.get("/q", (c) => c.json({ q: c.req.query("q") }));
    a.post("/post", async (c) => c.json({ name: (await c.req.json<{ name: string }>()).name }));
    a.get("/directory/:id", (c) => c.json(lookup(c.req.param("id"), c.req.query("lang")!)));
    const server = Bun.serve({ ...settings, fetch: a.fetch });
    return { url: server.url, stop: () => server.stop(true) };
  }
  if (side === "elysia") {
    const { Elysia } = await import("elysia");
    const a = new Elysia()
      .get("/text", () => "ok")
      .get("/json", () => ({ ok: true }))
      .get("/p/:id", ({ params }) => ({ id: params.id }))
      .get("/q", ({ query }) => ({ q: query.q }))
      .post("/post", ({ body }) => ({ name: (body as { name: string }).name }))
      .get("/directory/:id", ({ params, query }) => lookup(params.id, query.lang!))
      .listen(settings);
    return { url: a.server!.url, stop: () => a.stop() };
  }
  assert.equal(side, "fastify");
  const { default: fastify } = await import("fastify");
  const a = fastify();
  a.get("/text", () => "ok");
  a.get("/json", () => ({ ok: true }));
  a.get<{ Params: { id: string } }>("/p/:id", (c) => ({ id: c.params.id }));
  a.get<{ Querystring: { q: string } }>("/q", (c) => ({ q: c.query.q }));
  a.post<{ Body: { name: string } }>("/post", (c) => ({ name: c.body.name }));
  a.get<{ Params: { id: string }; Querystring: { lang: string } }>("/directory/:id", (c) =>
    lookup(c.params.id, c.query.lang),
  );
  const url = await a.listen({ host, port: 0 });
  return { url, stop: () => a.close() };
}

async function run(side: string, index: number, mode: string) {
  const extra = side === "sunx" && mode !== "common";
  const ready = performance.now();
  const server = await start(side, extra);
  const ms = round(performance.now() - ready);
  try {
    const paths = extra ? Object.keys(expected) : [...common];
    const probe = async (path: string) => {
      const url = new URL(path, server.url);
      assert.equal(url.hostname, host);
      const res = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
        ...(isPost(path)
          ? { method: "POST", body, headers: { "content-type": "application/json" } }
          : {}),
      });
      assert.equal(res.status, path === "/error" ? 409 : 200);
      assert.equal(await res.text(), expected[path]);
      const mime = res.headers.get("content-type")?.split(";")[0];
      assert.equal(
        mime,
        path === "/text" ? "text/plain" : "application/json",
        `${side} ${path} ${mime}`,
      );
      for (let i = 0; i < 3; i++)
        assert.equal(
          res.headers.get(`x-layer-${i}`),
          path === "/sync3" || path === "/mw3" || (path === "/mw1" && i === 0) ? "yes" : null,
        );
    };
    for (const p of paths) await probe(p);
    if (mode === "probe") return;
    const emit = (fields: object) => console.log(JSON.stringify({ side, index, mode, ...fields }));
    emit({ ms, ready: memory() });
    if (index % 2) paths.reverse();
    if (mode === "micro") {
      assert(server.app);
      for (const path of paths.filter((p) => !isPost(p))) {
        for (const n of [500, 8000]) {
          const before = heapStats().objectCount;
          let bytes = 0;
          const t = performance.now();
          for (let i = 0; i < n; i++)
            bytes += (await (await server.app.inject(path)).text()).length;
          const us = round(((performance.now() - t) * 1000) / n);
          assert.equal(bytes, n * expected[path]!.length);
          if (n === 8000) emit({ path, n, us, netObjects: heapStats().objectCount - before });
        }
      }
      return;
    }
    async function load(path: string, c: number, seconds: number, window: number) {
      const url = new URL(path, server.url);
      assert.equal(url.hostname, host);
      const args = [
        "oha",
        "-c",
        String(c),
        "-z",
        `${seconds}s`,
        "-w",
        "-t",
        "2s",
        "--connect-timeout",
        "2s",
        "-r",
        "0",
        "--http-version",
        "1.1",
        "--no-tui",
        "--disable-compression",
        "--output-format",
        "json",
      ];
      if (isPost(path)) args.push("-m", "POST", "-T", "application/json", "-d", body);
      const before = process.cpuUsage();
      const child = Bun.spawn([...args, url.href], {
        stdout: "pipe",
        stderr: "inherit",
        timeout: (seconds + 5) * 1000,
      });
      const [raw, code] = await Promise.all([child.stdout.text(), child.exited]);
      const cpu = process.cpuUsage(before);
      assert.equal(code, 0);
      const {
        summary: s,
        latencyPercentiles: l,
        statusCodeDistribution: status,
        errorDistribution: errors,
      } = JSON.parse(raw);
      const wanted = path === "/error" ? 409 : 200;
      const n = status[wanted];
      assert(n > 0);
      assert.deepEqual(status, { [wanted]: n });
      assert.deepEqual(errors ?? {}, {});
      assert.equal(s.totalData, n * expected[path]!.length);
      if (window < 0) return;
      const total = cpu.user + cpu.system;
      const latency = [l.p50, l.p90, l.p95, l.p99].map((v) => round(v * 1000));
      assert([...latency, s.requestsPerSec, s.total].every(Number.isFinite));
      emit({
        path,
        c,
        window,
        n,
        status: wanted,
        seconds: round(s.total),
        rps: Math.round(s.requestsPerSec),
        latency,
        cpuUs: round(total / n),
        cpuPct: round(total / (s.total * 10000)),
        mem: memory(),
      });
    }
    if (mode === "soak") {
      const p = "/directory/42?lang=zh";
      await load(p, 32, 1, -1);
      for (let i = 0; i < 12; i++) await load(p, 32, 10, i);
      assert.equal(server.app?.server.activeRequests, 0);
      await probe(p);
    } else
      for (const path of paths) {
        await load(path, 8, 0.4, -1);
        await load(path, 8, 1.5, 0);
      }
  } finally {
    await server.stop();
  }
}

const [mode, side, index] = Bun.argv.slice(2);
if (side) {
  assert(peers.includes(side));
  await run(side, Number(index), mode!);
} else {
  assert(mode === "probe" || mode === "measure");
  const records = [
    JSON.stringify({
      revision: Bun.revision,
      os: release(),
      cpu: cpus()[0]?.model,
      started: new Date().toISOString(),
      oha: Bun.spawnSync(["oha", "--version"]).stdout.toString().trim(),
    }),
  ];
  async function worker(kind: string, who: string, i: number) {
    const proc = Bun.spawn([process.execPath, import.meta.path, kind, who, String(i)], {
      env: { ...process.env, NODE_ENV: "production" },
      stdout: "pipe",
      stderr: "inherit",
      timeout: kind === "soak" ? 160000 : 50000,
    });
    const [text, code] = await Promise.all([proc.stdout.text(), proc.exited]);
    assert.equal(code, 0, `${kind}/${who}/${i}`);
    if (kind !== "probe") {
      const lines = text.trim().split(/\r?\n/);
      for (const line of lines) JSON.parse(line);
      records.push(...lines);
    }
    console.log(kind, who, i);
  }
  if (mode === "probe") for (const peer of peers) await worker("probe", peer, 0);
  else {
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < peers.length; j++)
        await worker("common", peers[(j + i) % peers.length]!, i);
      await worker("extra", "sunx", i);
      await worker("micro", "sunx", i);
    }
    await worker("soak", "sunx", 0);
    await Bun.write(new URL("./results.jsonl", import.meta.url), records.join("\n") + "\n");
  }
}
