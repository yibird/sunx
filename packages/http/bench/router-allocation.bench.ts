import { heapStats } from "bun:jsc";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

type Route = { info: { method: "GET"; path: string }; id: number };
type Probe = { path: string; id: number; params?: Record<string, string> };
type Matcher = typeof import("../src/routing/matcher.ts");

const routes: Route[] = [];
const add = (path: string) => {
  const id = routes.length + 1;
  routes.push({ info: { method: "GET", path }, id });
  return id;
};
const statics: Probe[] = [];
const short: Probe[] = [];
const long: Probe[] = [];
const tails: Probe[] = [];
const backtrack: Probe[] = [];
const misses: Probe[] = [];
const tailValues = [
  ["docs/intro", "docs/intro"],
  ["a%2Fb/data%20file", "a/b/data file"],
  ["%E4%B8%AD/%C3%A9", "中/é"],
  ["%E4%B8/%ZZ/%20", "%E4%B8/%ZZ/ "],
] as const;
for (let index = 0; index < 128; index++) {
  const staticPath = `/pages/${index}`;
  statics.push({ path: staticPath, id: add(staticPath) });
  const stem = `/api/resources/r${index}`;
  const shortId = add(`${stem}/:id`);
  const longStem = `/api/organizations/organization-${index.toString().padStart(3, "0")}`;
  const longId = add(`${longStem}/:id`);
  const otherStem = `/regional/${["americas", "asia-pacific", "europe", "middle-east"][index % 4]}-${(index * 2791).toString(36)}`;
  const otherId = add(`${otherStem}/:id/resource`);
  const tailStem = `/assets/b${index}`;
  const tailId = add(`${tailStem}/*`);
  for (let variation = 0; variation < 8; variation++) {
    const id = `item-${index}-${variation}`;
    short.push({ path: `${stem}/${id}`, id: shortId, params: { id } });
    long.push(
      { path: `${longStem}/${id}`, id: longId, params: { id } },
      { path: `${otherStem}/${id}/resource`, id: otherId, params: { id } },
    );
    const [input, value] = tailValues[variation % tailValues.length]!;
    tails.push({ path: `${tailStem}/${input}`, id: tailId, params: { "*": value } });
    misses.push({ path: `${longStem}/${id}/unregistered`, id: 0 });
  }
}
const backtrackId = add("/catalog/:section/:id/details");
add("/catalog/special/:id/summary");
add("/catalog/*/:id/summary");
for (let index = 0; index < 1024; index++) {
  const id = `product-${index}`;
  backtrack.push({
    path: `/catalog/special/${id}/details`,
    id: backtrackId,
    params: { section: "special", id },
  });
}
const mixed: Probe[] = [];
for (let index = 0; index < short.length; index++) {
  mixed.push(
    statics[index % statics.length]!,
    statics[(index + 19) % statics.length]!,
    statics[(index + 43) % statics.length]!,
    statics[(index + 71) % statics.length]!,
    short[index]!,
    long[index * 2]!,
    long[index * 2 + 1]!,
    tails[index]!,
    backtrack[index]!,
    misses[index]!,
  );
}
const cases = { static: statics, short, long, tails, backtrack, miss: misses, mixed };

const mode = process.argv[2] ?? "measure";
const source = resolve(import.meta.dir, "../src/routing/matcher.ts");
const override = Bun.env.ROUTER_MATCHER;
const inject = mode === "inject" || mode === "inject-count";
const countOperations = mode === "count" || mode === "inject-count";
const serverOverride = Bun.env.ROUTER_SERVER;
if (override || countOperations || serverOverride) {
  let contents = readFileSync(override ?? source, "utf8");
  if (countOperations) {
    const paramsSite = "(nullProto ? Object.create(null) : {})";
    if (!contents.includes(paramsSite)) throw new Error("Update the parameter-object probe");
    contents = contents
      .replaceAll(paramsSite, "(++benchCounts.params, " + paramsSite + ")")
      .replace(/\b(path|raw|value)\.slice\(/g, "benchSlice($1, ")
      .replace(/\braw\.split\(/g, "benchSplit(raw, ")
      .replace(/\bdecodeURIComponent\(/g, "benchDecode(")
      .replace(/\bpath\.indexOf\("\/", ([\w+ ]+)\)/g, "benchScan(path, $1)")
      .replace(/\braw\.indexOf\("\/", ([\w+ ]+)\)/g, "benchTailScan(raw, $1)");
    contents += `
export const benchCounts = { params: 0, slices: 0, splits: 0, splitParts: 0, decodes: 0, decodeErrors: 0, scans: 0, repeated: 0, tailScans: 0 };
const benchPositions = new Set<number>();
export function resetBenchRequest() { benchPositions.clear(); }
function benchSlice(input: string, start: number, end?: number) { benchCounts.slices++; return input.slice(start, end); }
function benchSplit(input: string, delimiter: string) {
  const parts = input.split(delimiter);
  benchCounts.splits++;
  benchCounts.splitParts += parts.length;
  return parts;
}
function benchDecode(input: string) {
  benchCounts.decodes++;
  try { return decodeURIComponent(input); } catch (error) { benchCounts.decodeErrors++; throw error; }
}
function benchScan(input: string, start: number) {
  benchCounts.scans++;
  if (benchPositions.has(start)) benchCounts.repeated++;
  benchPositions.add(start);
  return input.indexOf("/", start);
}
function benchTailScan(input: string, start: number) {
  benchCounts.tailScans++;
  return input.indexOf("/", start);
}
`;
  }
  Bun.plugin({
    name: "router-allocation-probe",
    setup(build) {
      build.onLoad({ filter: /[/\\]src[/\\]routing[/\\]matcher\.ts$/ }, ({ path }) => ({
        contents,
        loader: "ts",
        resolveDir: dirname(path),
      }));
      if (serverOverride) {
        build.onLoad({ filter: /[/\\]src[/\\]server[/\\]http-server\.ts$/ }, ({ path }) => ({
          contents: readFileSync(serverOverride, "utf8"),
          loader: "ts",
          resolveDir: dirname(path),
        }));
      }
    },
  });
}
const router: Matcher & {
  benchCounts?: Record<string, number>;
  resetBenchRequest?: () => void;
} = await import("../src/routing/matcher.ts");

function resetCounts() {
  if (countOperations)
    for (const key of Object.keys(router.benchCounts!)) router.benchCounts![key] = 0;
}

function sitesPerRequest(count: number) {
  return countOperations
    ? Object.fromEntries(
        Object.entries(router.benchCounts!).map(([key, total]) => [key, total / count]),
      )
    : undefined;
}

function counters() {
  const stats = heapStats() as ReturnType<typeof heapStats> & {
    mimalloc?: { allocated?: { total?: number }; malloc_count?: number };
  };
  const bytes = stats.mimalloc?.allocated?.total;
  const calls = stats.mimalloc?.malloc_count;
  if (bytes === undefined || calls === undefined)
    throw new Error("Missing Bun mimalloc statistics");
  return { bytes, calls };
}

function measure(probes: Probe[], lookup: (probe: Probe) => number, count: number) {
  let checksum = 0;
  const before = counters();
  const start = Bun.nanoseconds();
  for (let index = 0; index < count; index++) {
    if (countOperations) router.resetBenchRequest!();
    checksum += lookup(probes[index % probes.length]!);
  }
  const elapsed = Bun.nanoseconds() - start;
  const after = counters();
  const expected =
    Math.floor(count / probes.length) * probes.reduce((sum, probe) => sum + probe.id, 0) +
    probes.slice(0, count % probes.length).reduce((sum, probe) => sum + probe.id, 0);
  if (checksum !== expected) throw new Error(`Checksum mismatch ${checksum} != ${expected}`);
  return {
    count,
    checksum,
    errors: 0,
    throughput: (count * 1e9) / elapsed,
    bytes: (after.bytes - before.bytes) / count,
    allocatorCalls: (after.calls - before.calls) / count,
  };
}

console.log(JSON.stringify({ mode, runtime: Bun.revision, routes: routes.length }));
if (inject) {
  const { defineController, HttpFactory, HttpModule } = await import("../index.ts");
  const Controller = defineController((builder) => {
    for (const route of routes) {
      builder.get(route.info.path, (ctx) => {
        if (route.id % 2 === 0)
          return `${route.id}:${ctx.rawParams.id ?? ctx.rawParams["*"] ?? ""}`;
        return String(route.id);
      });
    }
  });
  const app = await HttpFactory.create(
    { imports: [HttpModule.forRoot({})], providers: [Controller] },
    { autoBootstrap: true, logger: false },
  );
  const request = mixed.map((probe) => ({
    url: `http://localhost${probe.path}`,
    status: probe.id === 0 ? 404 : 200,
    body:
      probe.id % 2 === 0
        ? `${probe.id}:${probe.params?.id ?? probe.params?.["*"] ?? ""}`
        : String(probe.id),
  }));
  try {
    for (const probe of request) {
      const response = await app.inject(probe.url);
      if (
        response.status !== probe.status ||
        (probe.status === 200 && (await response.text()) !== probe.body)
      )
        throw new Error(probe.url);
    }
    const count = 20_480;
    for (let round = -2; round < 3; round++) {
      let checksum = 0;
      const times = new Float64Array(count);
      const before = counters();
      resetCounts();
      for (let index = 0; index < count; index++) {
        const probe = request[index % request.length]!;
        if (countOperations) router.resetBenchRequest!();
        const start = Bun.nanoseconds();
        const response = await app.inject(probe.url);
        times[index] = Bun.nanoseconds() - start;
        if (response.status !== probe.status) throw new Error(probe.url);
        checksum += response.status;
      }
      const after = counters();
      if (round < 0) continue;
      const total = times.reduce((sum, value) => sum + value, 0);
      times.sort();
      console.log(
        JSON.stringify({
          name: "inject-mixed",
          count,
          checksum,
          errors: 0,
          throughput: (count * 1e9) / total,
          p50: times[Math.floor(count * 0.5)],
          p95: times[Math.floor(count * 0.95)],
          p99: times[Math.floor(count * 0.99)],
          bytes: (after.bytes - before.bytes) / count,
          allocatorCalls: (after.calls - before.calls) / count,
          sites: sitesPerRequest(count),
        }),
      );
    }
  } finally {
    await app.close();
  }
} else {
  const compiled = router.compileRouteMatcher(routes);
  const lookup = (probe: Probe) => router.matchRouteFast(compiled, "GET", probe.path)?.id ?? 0;
  for (const [name, probes] of Object.entries(cases)) {
    if (mode === "profile" && name !== "mixed") continue;
    for (const probe of probes) {
      if (
        lookup(probe) !== probe.id ||
        JSON.stringify(router.lastMatchedParams) !== JSON.stringify(probe.params)
      )
        throw new Error(probe.path);
    }
    const count = mode === "profile" ? 8_000_000 : 245_760;
    measure(probes, lookup, 250_000);
    resetCounts();
    const result = measure(probes, lookup, count);
    console.log(
      JSON.stringify({
        name,
        ...result,
        sites: sitesPerRequest(count),
      }),
    );
  }
}
