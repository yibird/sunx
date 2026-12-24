// Run: bun packages/http/qa/local-baseline.ts. Only fixed local listeners are measured.
import { strict as assert } from "node:assert";

const settings = { hostname: "127.0.0.1", port: 0, development: false };
const reply = () =>
  new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
const withHeader = (i: number) => async (_ctx: unknown, next: () => Promise<Response>) => {
  const response = await next();
  response.headers.set(`x-step-${i}`, "ok");
  return response;
};

async function start(side: "bun" | "sunx") {
  const layers = [1, 2, 3].map(withHeader);
  if (side === "bun") {
    const chain = layers.reduceRight<() => Promise<Response>>(
      (next, layer) => () => layer(undefined, next),
      () => Promise.resolve(reply()),
    );
    const server = Bun.serve({
      ...settings,
      routes: { "/json": { GET: reply }, "/mw": { GET: chain } },
      fetch: () => new Response(null, { status: 404 }),
    });
    return { url: server.url.href, stop: () => server.stop(true) };
  }
  const { HttpFactory, HttpModule, defineController } = await import("../index.ts");
  const Routes = defineController("/", (r) => {
    r.get("/json", reply);
    r.get("/mw", { middleware: layers }, reply);
  });
  const app = await HttpFactory.create(
    {
      providers: [Routes],
      imports: [HttpModule.forRoot({ server: settings, shutdown: { timeout: 2000 } })],
    },
    { logger: false },
  );
  const server = await app.listen(0);
  return { url: server.url!, stop: () => app.close() };
}

function memory() {
  const { heapUsed, rss } = process.memoryUsage();
  return { heapMiB: +(heapUsed / 1048576).toFixed(2), rssMiB: +(rss / 1048576).toFixed(2) };
}

async function sample(side: "bun" | "sunx", reverse: boolean) {
  const server = await start(side);
  try {
    const paths = reverse ? ["/mw", "/json"] : ["/json", "/mw"];
    for (const path of paths) {
      const res = await fetch(new URL(path, server.url), {
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '{"ok":true}');
      assert.equal(res.headers.get("content-type"), "application/json");
      for (const i of [1, 2, 3])
        assert.equal(res.headers.get(`x-step-${i}`), path === "/mw" ? "ok" : null);
    }
    const ready = memory();
    for (const path of paths) {
      for (const count of [500, 8000]) {
        const url = new URL(path, server.url);
        assert.equal(url.hostname, "127.0.0.1");
        const before = process.cpuUsage();
        const child = Bun.spawn(
          [
            "oha",
            "-c",
            "6",
            "-n",
            String(count),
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
            url.href,
          ],
          { stdout: "pipe", stderr: "inherit", timeout: 6000 },
        );
        const [text, code] = await Promise.all([child.stdout.text(), child.exited]);
        const cpu = process.cpuUsage(before);
        const end = memory();
        assert.equal(code, 0);
        const data = JSON.parse(text);
        assert.deepEqual(data.statusCodeDistribution, { "200": count });
        assert.equal(data.summary.successRate, 1);
        assert.deepEqual(data.errorDistribution ?? {}, {});
        assert.equal(data.summary.totalData, count * 11);
        if (count === 500) continue;
        const { p50, p95, p99 } = data.metrics.latency_ms;
        const rps = data.metrics.requests_per_sec;
        assert([rps, p50, p95, p99].every(Number.isFinite));
        console.log(
          JSON.stringify({
            side,
            path,
            rps: Math.round(rps),
            p50,
            p95,
            p99,
            cpuUsPerRequest: +((cpu.user + cpu.system) / count).toFixed(2),
            ready,
            end,
          }),
        );
      }
    }
  } finally {
    await server.stop();
  }
}

const side = Bun.argv[2];
if (side === "sunx" || side === "bun") {
  await sample(side, Bun.argv[3] === "reverse");
} else {
  assert(Bun.which("oha"), "oha is required on PATH");
  for (let round = 0; round < 4; round++) {
    for (const name of round % 2 ? ["sunx", "bun"] : ["bun", "sunx"]) {
      console.log(`round=${round + 1} side=${name}`);
      const child = Bun.spawn(
        [process.execPath, import.meta.path, name, round >= 2 ? "reverse" : "forward"],
        {
          env: { ...process.env, NODE_ENV: "production" },
          stdout: "inherit",
          stderr: "inherit",
          timeout: 32000,
        },
      );
      assert.equal(await child.exited, 0);
    }
  }
}
