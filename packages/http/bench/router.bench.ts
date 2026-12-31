import { heapStats } from "bun:jsc";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { HttpMethod } from "../index.ts";

type MatcherModule = typeof import("../src/routing/matcher.ts");
type Route = { info: { method: HttpMethod; path: string }; id: number };
type Probe = { path: string; id: number; key?: string; value?: string };
type Workload = { name: string; probes: Probe[] };

const routes: Route[] = [];
const workloads: Workload[] = [
  { name: "static", probes: [] },
  { name: "param", probes: [] },
  { name: "wildcard", probes: [] },
  { name: "miss", probes: [] },
  { name: "long-param", probes: [] },
];
const [statics, params, wildcards, misses, longParams] = workloads as [
  Workload,
  Workload,
  Workload,
  Workload,
  Workload,
];
const add = (path: string) => {
  const id = routes.length + 1;
  routes.push({ info: { method: "GET", path }, id });
  return id;
};
for (let index = 0; index < 256; index++) {
  statics.probes.push({ path: `/pages/${index}`, id: add(`/pages/${index}`) });
  const prefix = `/api/resources/r${index}`;
  const item = `item-${index}`;
  params.probes.push({
    path: `${prefix}/${item}`,
    id: add(`${prefix}/:id`),
    key: "id",
    value: item,
  });
  params.probes.push({
    path: `${prefix}/${item}/versions/v1`,
    id: add(`${prefix}/:id/versions/:version`),
    key: "id",
    value: item,
  });
  misses.probes.push({ path: `${prefix}/${item}/no-match`, id: 0 });
}
for (let index = 0; index < 128; index++) {
  const prefix = `/assets/b${index}`;
  const suffix = index % 4 === 0 ? "a%20b/data%2Ffile" : "images/photo.png";
  wildcards.probes.push({
    path: `${prefix}/${suffix}`,
    id: add(`${prefix}/*`),
    key: "*",
    value: decodeURIComponent(suffix),
  });
  wildcards.probes.push({
    path: `/preview/b${index}/images/file`,
    id: add(`/preview/b${index}/*/file`),
    key: "*",
    value: "images",
  });
  const longPrefix = `/api/organizations/organization-${index}`;
  longParams.probes.push({
    path: `${longPrefix}/item`,
    id: add(`${longPrefix}/:id`),
    key: "id",
    value: "item",
  });
}
const mixed: Workload = { name: "mixed", probes: [] };
for (let index = 0; index < 256; index++) {
  mixed.probes.push(
    ...Array<Probe>(4).fill(statics.probes[index]!),
    params.probes[index * 2]!,
    params.probes[index * 2 + 1]!,
    longParams.probes[index % 128]!,
    wildcards.probes[index]!,
    wildcards.probes[(index + 53) % 256]!,
    misses.probes[index]!,
  );
}
workloads.push(mixed);

const candidatePath = Bun.env.ROUTER_MATCHER;
const mode = process.argv[2] ?? "matcher";
const repetitions = Number(Bun.env.ROUTER_ROUNDS ?? "7");
const iterationCount = mode === "inject" ? 20_000 : 500_000;
const baseline = candidatePath ? pathToFileURL(resolve(candidatePath)).href : undefined;
if (candidatePath && mode === "inject") {
  const contents = readFileSync(candidatePath, "utf8");
  Bun.plugin({
    name: "router-benchmark-baseline",
    setup(build) {
      build.onLoad({ filter: /[/\\]src[/\\]routing[/\\]matcher\.ts$/ }, ({ path }) => ({
        contents,
        loader: "ts",
        resolveDir: resolve(path, ".."),
      }));
    },
  });
}
const router: MatcherModule = await import(baseline ?? "../src/routing/matcher.ts");
const quantile = (sorted: Float64Array, fraction: number) =>
  sorted[Math.floor((sorted.length - 1) * fraction)]!;

function allocatorTotal(stats: ReturnType<typeof heapStats>): number | undefined {
  const runtimeStats = stats as typeof stats & { mimalloc?: { allocated?: { total?: number } } };
  return runtimeStats.mimalloc?.allocated?.total;
}

function memoryPerRequest(probes: Probe[], invoke: (probe: Probe) => number) {
  const count = 100_000;
  const keep = new Array<unknown>(count).fill(null);
  Bun.gc(true);
  const before = heapStats();
  for (let index = 0; index < count; index++) {
    invoke(probes[index % probes.length]!);
    keep[index] = router.lastMatchedParams;
  }
  const allocated = heapStats();
  Bun.gc(true);
  const after = heapStats();
  if (keep.length !== count || keep[count - 1] !== router.lastMatchedParams)
    throw new Error("Retention check failed");
  const olderTotal = allocatorTotal(before);
  const newerTotal = allocatorTotal(allocated);
  return {
    retainedBytesPerRequest: (after.heapSize - before.heapSize) / count,
    allocatorBytesPerRequest:
      olderTotal === undefined || newerTotal === undefined
        ? undefined
        : (newerTotal - olderTotal) / count,
  };
}

console.log(JSON.stringify({ mode, runtime: Bun.revision, routes: routes.length, repetitions }));
if (mode === "inject") {
  const { defineController, HttpFactory, HttpModule } = await import("../index.ts");
  const Controller = defineController((builder) => {
    for (const route of routes) builder.get(route.info.path, () => String(route.id));
  });
  const app = await HttpFactory.create(
    { imports: [HttpModule.forRoot({})], providers: [Controller] },
    { autoBootstrap: true, logger: false },
  );
  try {
    const probes = mixed.probes.map((probe) => ({
      ...probe,
      url: `http://localhost${probe.path}`,
    }));
    for (const probe of probes) {
      const response = await app.inject(probe.url);
      if (
        probe.id === 0
          ? response.status !== 404
          : response.status !== 200 || (await response.text()) !== String(probe.id)
      ) {
        throw new Error(`Unexpected response for ${probe.path}`);
      }
    }
    for (let round = -1; round < repetitions; round++) {
      let statusSum = 0;
      const samples = new Float64Array(iterationCount);
      const begin = Bun.nanoseconds();
      for (let index = 0; index < iterationCount; index++) {
        const probe = probes[index % probes.length]!;
        const start = Bun.nanoseconds();
        const response = await app.inject(probe.url);
        samples[index] = Bun.nanoseconds() - start;
        if (response.status !== (probe.id === 0 ? 404 : 200)) throw new Error(probe.path);
        statusSum += response.status;
      }
      const elapsed = Bun.nanoseconds() - begin;
      if (round < 0) continue;
      samples.sort();
      console.log(
        JSON.stringify({
          name: "inject-mixed",
          round,
          ops: (1e9 * iterationCount) / elapsed,
          statusSum,
          p50: quantile(samples, 0.5),
          p95: quantile(samples, 0.95),
          p99: quantile(samples, 0.99),
        }),
      );
    }
  } finally {
    await app.close();
  }
} else {
  const compiled = router.compileRouteMatcher(routes);
  const invoke = (probe: Probe) => router.matchRouteFast(compiled, "GET", probe.path)?.id ?? 0;
  for (const { name, probes } of workloads) {
    if (mode === "profile" && name !== "mixed") continue;
    for (const probe of probes) {
      if (
        invoke(probe) !== probe.id ||
        (probe.key === undefined
          ? router.lastMatchedParams !== undefined
          : router.lastMatchedParams?.[probe.key] !== probe.value)
      )
        throw new Error(probe.path);
    }
    const periodSum = probes.reduce((sum, probe) => sum + probe.id, 0);
    const run = (count: number) => {
      let sum = 0;
      for (let index = 0; index < count; index++) sum += invoke(probes[index % probes.length]!);
      const expected =
        Math.floor(count / probes.length) * periodSum +
        probes.slice(0, count % probes.length).reduce((total, probe) => total + probe.id, 0);
      if (sum !== expected) throw new Error(`${name}: invalid checksum`);
      return sum;
    };
    run(iterationCount);
    if (mode === "profile") {
      console.log(JSON.stringify({ name, checksum: run(12_000_000) }));
      continue;
    }
    for (let round = 0; round < repetitions; round++) {
      const begin = Bun.nanoseconds();
      const checksum = run(iterationCount);
      const elapsed = Bun.nanoseconds() - begin;
      const samples = new Float64Array(16_384);
      for (let index = 0; index < samples.length; index++) {
        const probe = probes[index % probes.length]!;
        const start = Bun.nanoseconds();
        const id = invoke(probe);
        samples[index] = Bun.nanoseconds() - start;
        if (id !== probe.id) throw new Error(probe.path);
      }
      samples.sort();
      console.log(
        JSON.stringify({
          name,
          round,
          ops: (1e9 * iterationCount) / elapsed,
          checksum,
          p50: quantile(samples, 0.5),
          p95: quantile(samples, 0.95),
          p99: quantile(samples, 0.99),
          ...(round === 0 ? memoryPerRequest(probes, invoke) : {}),
        }),
      );
    }
  }
}
