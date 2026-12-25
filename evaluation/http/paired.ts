import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const [baseline, side, iteration] = Bun.argv.slice(2);
assert(baseline, "Pass a snapshot of packages/http with the same workspace dependencies");
const query = z.object({ page: z.coerce.number().int(), tag: z.array(z.string()) });
const params = z.object({ id: z.string() });
const headers = z.object({ "x-test": z.literal("yes") });
const payload = '{"id":"42"}';
const search = "?page=2&tag=abc&tag=caf%C3%A9+bar";
const mapped = {
  responseMode: "validate",
  response: {
    200: z.object({ count: z.string().transform(Number).pipe(z.number()) }),
    201: z.object({ created: z.string() }),
    202: z.object({ job: z.string() }),
    400: z.object({ error: z.string() }),
  },
  responseHeaders: { "x-contract": "mapped" },
} as const;
const cases = [
  ["/static", "ok"],
  ["/p/42", "42"],
  ["/lookup/42", "42"],
  ["/validate/42" + search, "42:2:café bar"],
  ["/multi/42" + search, "42:2:yes"],
  ["/post", payload],
  ["/async/42", "42"],
  ["/mapped/42", '{"count":42}'],
  ["/chain/42", '{"count":42}'],
  [
    "/invalid",
    '{"statusCode":400,"message":"Request validation failed","details":{"issues":[{"source":"query","message":"missing page"}]}}',
  ],
] as const;
const candidate = resolve(import.meta.dir, "../../packages/http");
const spec = (root: string, file: string) => pathToFileURL(resolve(root, file)).href;
const control = process.env.NATIVE_CONTROL === "1";
const scenarios = control ? cases.slice(0, 2) : cases;
const rounds = control ? 12 : 6;

async function sample(root: string, index: number) {
  const http: typeof import("@sunxjs/http") = await import(spec(root, "index.ts"));
  const { nativeRoutes } = await import(spec(root, "src/server/native-routes.ts"));
  const matcher = await import(spec(root, "src/routing/matcher.ts"));
  const { compileRouteValidator } = await import(spec(root, "src/validation/route-validator.ts"));
  const Routes = http.defineController("/", (r) => {
    r.get("/static", () => "ok");
    r.get("/mapped/:id", mapped, (c) => ({ count: c.params.id }));
    r.get(
      "/chain/:id",
      { ...mapped, middleware: [async (_ctx, next) => await next()] },
      async (c) => ({ count: c.params.id }),
    );
    r.get("/p/:id", (c) => c.params.id);
    r.get("/lookup/:id", (c) => c.params.id);
    r.get("/lookup/*", () => "fallback");
    r.get(
      "/validate/:id",
      { params, query },
      (c) => `${c.params.id}:${c.query.page}:${c.query.tag[1]}`,
    );
    r.get(
      "/multi/:id",
      { params, query, headers },
      (c) => `${c.params.id}:${c.query.page}:${c.headers["x-test"]}`,
    );
    r.post("/post", { body: params, status: 200 }, (c) => c.body);
    r.get(
      "/async/:id",
      { middleware: [async (_ctx, next) => await next()] },
      async (c) => c.params.id,
    );
    r.get(
      "/invalid",
      { query: http.createSchemaAdapter(() => ({ issues: [{ message: "missing page" }] })) },
      (c) => c.json(c.query),
    );
  });
  await using app = await http.HttpFactory.create(
    {
      providers: [Routes],
      imports: [http.HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 } })],
    },
    { logger: false, banner: false },
  );
  const server = await app.listen();
  const base = new URL(server.url!);
  assert.equal(base.hostname, "127.0.0.1");
  const routes = server.routes.map((info) => ({ info }));
  const native = nativeRoutes(routes).map((r: { path: string }) => r.path);
  assert(native.includes("/p/:id") && !native.includes("/lookup/:id"));
  if (!control) {
    const table = matcher.compileRouteMatcher(routes);
    const paths = Array.from({ length: 128 }, (_, i) => `/lookup/${100 + i}`);
    const { RequestContext } = await import(spec(root, "src/context/request-context.ts"));
    const request = Object.assign(
      new Request(new URL(`/multi/42${search}`, base).href, {
        headers: { "x-test": "yes" },
      }),
      { params: { id: "42" } },
    );
    const ctx = new RequestContext(
      request,
      server.routes.find((route) => route.path === "/multi/:id"),
    );
    const validate = compileRouteValidator({ params, query, headers });
    const micros: Record<string, number> = {};
    function micro(name: string, n: number, fn: (i: number) => number) {
      for (const count of [n / 10, n]) {
        let total = 0;
        const start = Bun.nanoseconds();
        for (let i = 0; i < count; i++) total += fn(i);
        const ns = (Bun.nanoseconds() - start) / count;
        assert.equal(total, count * 3);
        if (count === n) micros[name] = +ns.toFixed(2);
      }
    }
    micro("matcher", 1_000_000, (i) => {
      matcher.matchRouteFast(table, "GET", paths[i & 127]!);
      return matcher.lastMatchedParams!.id!.length;
    });
    const { parseQueryRecord } = await import(spec(root, "src/validation/input-parsers.ts"));
    const queryUrl = request.url;
    micro("query", 300_000, () => parseQueryRecord(queryUrl).tag[0].length);
    micro("multi", 100_000, () => validate(ctx).query.page + 1);
    // Time only compilation, not controller definition, socket setup or request handling.
    const Catalog = http.defineController("/catalog", (r) => {
      for (let i = 0; i < 200; i++) r.get(`/${i}`, mapped, () => ({ count: "42" }));
    });
    const compileMs: number[] = [];
    for (let i = 0; i < 6; i++) {
      await using catalog = await http.HttpFactory.create(
        { providers: [Catalog], imports: [http.HttpModule.forRoot()] },
        { logger: false, autoBootstrap: false },
      );
      const start = performance.now();
      await catalog.bootstrap();
      const elapsed = performance.now() - start;
      assert.equal(catalog.server.routes.length, 200);
      assert.equal(await (await catalog.inject("/catalog/199")).text(), '{"count":42}');
      if (i > 0) compileMs.push(+elapsed.toFixed(4));
    }
    console.log(JSON.stringify({ side, index, micros, compileMs, revision: Bun.revision }));
  }
  // Balance path order independently of AB/BA in the focused control.
  const reverse = control ? index % 4 >= 2 : index % 2;
  for (const [path, expected] of reverse ? [...scenarios].reverse() : scenarios) {
    const url = new URL(path, base);
    const post = path === "/post";
    const status = path === "/invalid" ? 400 : 200;
    const init = {
      method: post ? "POST" : "GET",
      headers: { "x-test": "yes", "content-type": "application/json" },
      ...(post ? { body: payload } : {}),
    };
    for (const live of [false, true]) {
      const request = new Request(url.href, init);
      const res = live
        ? await fetch(request, { redirect: "error", signal: AbortSignal.timeout(2000) })
        : await app.inject(request);
      assert.equal(res.status, status);
      assert.equal(await res.text(), expected);
      const mappedResponse = path === "/mapped/42" || path === "/chain/42";
      assert.equal(res.headers.get("x-contract"), mappedResponse ? "mapped" : null);
      assert.equal(
        res.headers.get("content-type")?.split(";")[0],
        post || mappedResponse || status === 400 ? "application/json" : "text/plain",
      );
    }
    for (const n of [2000, 18000]) {
      const cmd = [
        "oha",
        "-c",
        "6",
        "-n",
        String(n),
        "--http-version",
        "1.1",
        "--disable-compression",
        "-t",
        "2s",
        "--connect-timeout",
        "2s",
        "-r",
        "0",
        "--no-tui",
        "--output-format",
        "json",
        "-H",
        "x-test: yes",
        "-T",
        "application/json",
      ];
      if (post) cmd.push("-m", "POST", "-d", payload);
      const start = process.cpuUsage();
      const child = Bun.spawn([...cmd, url.href], {
        stdout: "pipe",
        stderr: "inherit",
        timeout: 12000,
      });
      const [raw, exit] = await Promise.all([child.stdout.text(), child.exited]);
      const cpu = process.cpuUsage(start);
      assert.equal(exit, 0, `oha exited ${exit}: side=${side} round=${index} ${path} n=${n}`);
      const { summary, latencyPercentiles, statusCodeDistribution, errorDistribution } =
        JSON.parse(raw);
      assert.deepEqual(statusCodeDistribution, { [status]: n });
      assert.deepEqual(errorDistribution ?? {}, {});
      assert.equal(summary.totalData, Buffer.byteLength(expected) * n);
      if (n === 18000)
        console.log(
          JSON.stringify({
            side,
            index,
            path: url.pathname,
            n,
            status,
            bytes: summary.totalData,
            errors: Object.values<number>(errorDistribution ?? {}).reduce(
              (sum, count) => sum + count,
              0,
            ),
            rps: Math.round(summary.requestsPerSec),
            cpuUs: +((cpu.user + cpu.system) / n).toFixed(2),
            p99Ms: +(latencyPercentiles.p99 * 1000).toFixed(4),
          }),
        );
    }
  }
  assert.equal(server.activeRequests, 0);
}

async function compare(baseline: string) {
  assert.notEqual(resolve(baseline), candidate);
  const output: string[] = [];
  for (let index = 0; index < rounds; index++)
    for (const version of index % 2 ? ["B", "A"] : ["A", "B"]) {
      const proc = Bun.spawn(
        [process.execPath, import.meta.path, baseline, version, String(index)],
        {
          env: { ...process.env, NODE_ENV: "production" },
          stdout: "pipe",
          stderr: "inherit",
          timeout: 90000,
        },
      );
      const [raw, exit] = await Promise.all([proc.stdout.text(), proc.exited]);
      assert.equal(exit, 0);
      const lines = raw.trim().split(/\r?\n/);
      assert.equal(lines.length, scenarios.length + (control ? 0 : 1));
      output.push(...lines);
    }
  console.log(output.join("\n"));
}
if (side) await sample(side === "A" ? resolve(baseline) : candidate, Number(iteration));
else await compare(baseline);
