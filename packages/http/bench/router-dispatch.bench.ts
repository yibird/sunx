import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { heapStats } from "bun:jsc";

const override = Bun.env.ROUTER_DISPATCH_ROOT;
if (override) {
  Bun.plugin({
    name: "router-dispatch-variant",
    setup(build) {
      build.onLoad(
        { filter: /[/\\]http[/\\]src[/\\](server|middleware|routing|context)[/\\][^/\\]+\.ts$/ },
        ({ path }) => {
          const target = join(override, path.replaceAll("\\", "/").split("/src/").at(-1)!);
          if (!existsSync(target)) return undefined;
          return {
            contents: readFileSync(target, "utf8"),
            loader: "ts",
            resolveDir: dirname(path),
          };
        },
      );
    },
  });
}
const { defineController, HttpFactory, HttpModule } = await import("../index.ts");
const { HttpDispatcher } = await import("../src/server/dispatch.ts");
const mode = process.argv[2] ?? "inject";
const tcp = mode === "tcp" || mode === "tcp-observe";
const observed = mode === "observe" || mode === "tcp-observe";
const profile = mode === "profile";
const origin = "http://localhost";

type Probe = { kind: string; path: string; method: string; status: number; body?: string };
const probes: Probe[] = [];
function probe(kind: string, path: string, body?: string, method = "GET", status = 200): Probe {
  return { kind, path, method, status, body };
}
const Controller = defineController((routes) => {
  routes.get("/hot/a", () => "a");
  routes.get("/hot/b", () => "b");
  routes.get("/users/:id", (ctx) => ctx.rawParams.id);
  routes.get("/archive/*/entry", (ctx) => ctx.rawParams["*"]);
  routes.get("/head/:id", (ctx) => ctx.rawParams.id);
  routes.get("/data/:id", (ctx) => ({ id: ctx.rawParams.id }));
  routes.get("/async/:id", async (ctx) => {
    await Promise.resolve();
    return ctx.rawParams.id;
  });
  routes.get(
    "/layer/:id",
    {
      middleware: [{ sync: true, handle: (_ctx, next) => next() }],
    },
    (ctx) => ctx.rawParams.id,
  );
  for (let index = 0; index < 128; index++) {
    const branch = `/org/organization-${index}`;
    routes.get(`${branch}/:id/details`, (ctx) => ctx.rawParams.id);
    routes.get(`/catalog/${index}`, () => String(index));
  }
});
for (let index = 0; index < 128; index++) {
  const id = `item-${index}`;
  probes.push(
    probe("hot", "/hot/a", "a"),
    probe("hot", "/hot/a", "a"),
    probe("native-param", `/users/${id}`, id),
    probe("hot-query", `/hot/a?trace=${index}`, "a"),
    probe("long-param", `/org/organization-${index}/${id}/details`, id),
    probe("mid-wildcard", `/archive/a%2Fb-${index}/entry`, `a/b-${index}`),
    probe("head", `/head/${id}`, "", "HEAD"),
    probe("hot", "/hot/b", "b"),
    probe("miss", `/org/organization-${index}/${id}/missing`, undefined, "GET", 404),
    probe("unicode", "/users/%E4%B8%AD", "中"),
    probe("exact", `/catalog/${index}`, String(index)),
    probe("miss-method", `/users/${id}`, undefined, "POST", 404),
    probe("json", `/data/${id}`, JSON.stringify({ id })),
    probe("async", `/async/${id}`, id),
    probe("middleware", `/layer/${id}`, id),
  );
}
if (Bun.env.ROUTER_DISPATCH_KIND) {
  const selected = probes.filter((entry) => entry.kind === Bun.env.ROUTER_DISPATCH_KIND);
  if (selected.length === 0) throw new Error("Unknown ROUTER_DISPATCH_KIND");
  probes.splice(0, probes.length, ...selected);
}

const originalNative = HttpDispatcher.prototype.buildNativeHandler;
const originalRoute = HttpDispatcher.prototype.handleRoute;
const originalMiss = HttpDispatcher.prototype.handleUnmatched;
let traced: string | undefined;
let dispatchCount = 0;
if (tcp) {
  HttpDispatcher.prototype.buildNativeHandler = function (...args) {
    const handler = originalNative.apply(this, args);
    return (request, server) => {
      if (dispatchCount !== 0) traced = "native";
      return handler(request, server);
    };
  };
  HttpDispatcher.prototype.handleRoute = function (...args) {
    if (dispatchCount !== 0) traced = "fallback";
    return originalRoute.apply(this, args);
  };
  HttpDispatcher.prototype.handleUnmatched = function (...args) {
    if (dispatchCount !== 0) traced = "unmatched";
    return originalMiss.apply(this, args);
  };
}
let notified = 0;
const create = () =>
  HttpFactory.create(
    {
      imports: [
        HttpModule.forRoot({
          server: { hostname: "127.0.0.1", port: 0, development: false },
          ...(observed
            ? {
                onSettled: () => {
                  notified++;
                },
              }
            : {}),
        }),
      ],
      providers: [Controller],
    },
    { autoBootstrap: true, logger: false },
  );
let app = await create();

function nativeCalls(stats: ReturnType<typeof heapStats>) {
  const augmented = stats as typeof stats & {
    mimalloc?: { malloc_count?: number; allocated?: { total?: number } };
  };
  return { calls: augmented.mimalloc?.malloc_count, bytes: augmented.mimalloc?.allocated?.total };
}

try {
  let server = tcp ? await app.listen(0) : undefined;
  let urls = probes.map((entry) => new URL(entry.path, server?.url ?? origin).href);
  const call = tcp
    ? (entry: Probe, url: string) => fetch(url, { method: entry.method })
    : (entry: Probe, url: string) =>
        entry.method === "GET"
          ? app.inject(new Request(url))
          : app.inject(new Request(url, { method: entry.method }));
  const surface: Record<string, number> = {};
  const pathsByKind: Record<string, string> = {};
  for (let index = 0; index < probes.length; index++) {
    const entry = probes[index]!;
    traced = undefined;
    dispatchCount = 1;
    const response = await call(entry, urls[index]!);
    const body = await response.text();
    if (response.status !== entry.status || (entry.body !== undefined && body !== entry.body))
      throw new Error(`Invalid ${entry.method} ${entry.path}: ${response.status} ${body}`);
    if (tcp) {
      if (traced === undefined) throw new Error(`Unobserved TCP route ${entry.path}`);
      surface[traced] = (surface[traced] ?? 0) + 1;
      pathsByKind[entry.kind] = traced;
    }
  }
  dispatchCount = 0;
  HttpDispatcher.prototype.buildNativeHandler = originalNative;
  HttpDispatcher.prototype.handleRoute = originalRoute;
  HttpDispatcher.prototype.handleUnmatched = originalMiss;
  if (tcp) {
    await app.close();
    app = await create();
    server = await app.listen(0);
    urls = probes.map((entry) => new URL(entry.path, server?.url ?? origin).href);
  }
  const target = tcp ? 11_520 : profile ? 307_200 : 61_440;
  const sampleCount = Math.ceil(target / probes.length) * probes.length;
  const lanes = tcp ? 16 : 1;
  console.log(
    JSON.stringify({
      mode,
      runtime: Bun.revision,
      fixture: probes.length,
      sampleCount,
      lanes,
      surface,
      pathsByKind,
    }),
  );
  for (let round = -1; round < (profile ? 1 : 3); round++) {
    let checksum = 0;
    const latency = new Float64Array(sampleCount);
    const before = nativeCalls(heapStats());
    const hookStart = notified;
    const begin = Bun.nanoseconds();
    const runLane = async (lane: number) => {
      for (let iteration = lane; iteration < sampleCount; iteration += lanes) {
        const index = iteration % probes.length;
        const entry = probes[index]!;
        const start = Bun.nanoseconds();
        const response = await call(entry, urls[index]!);
        if (response.status !== entry.status) throw new Error(entry.path);
        if (tcp) {
          const body = await response.text();
          if (entry.body !== undefined && body !== entry.body) throw new Error(entry.path);
        }
        latency[iteration] = Bun.nanoseconds() - start;
        checksum += response.status;
      }
    };
    if (lanes === 1) await runLane(0);
    else await Promise.all(Array.from({ length: lanes }, (_, lane) => runLane(lane)));
    const elapsed = Bun.nanoseconds() - begin;
    const after = nativeCalls(heapStats());
    if (observed && notified - hookStart !== sampleCount)
      throw new Error("Observer count mismatch");
    if (round < 0) continue;
    latency.sort();
    console.log(
      JSON.stringify({
        round,
        mode,
        sampleCount,
        checksum,
        errors: 0,
        observed: notified - hookStart,
        rps: (sampleCount * 1e9) / elapsed,
        p50: latency[Math.floor(sampleCount * 0.5)],
        p95: latency[Math.floor(sampleCount * 0.95)],
        p99: latency[Math.floor(sampleCount * 0.99)],
        calls:
          before.calls === undefined || after.calls === undefined
            ? undefined
            : (after.calls - before.calls) / sampleCount,
        bytes:
          before.bytes === undefined || after.bytes === undefined
            ? undefined
            : (after.bytes - before.bytes) / sampleCount,
      }),
    );
  }
} finally {
  await app.close();
}
