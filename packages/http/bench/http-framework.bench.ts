import { mkdir } from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * 同机、同 Bun 版本的 HTTP 框架对比基准。
 *
 * - 第三方框架只安装到系统临时目录，不写入仓库依赖。
 * - 每个框架启动独立进程，统一监听 127.0.0.1:0，使用同一个 oha 负载生成器。
 * - 先校验响应，再预热，按多个并发级别交错采样。
 *
 * 运行：bun --cwd packages/http bench:http
 * 快速校验：BENCH_QUICK=1 bun --cwd packages/http bench:http
 */

const PINNED = {
  "@dunx/core": "3.10.6",
  "@dunx/http": "3.10.6",
  "@dunx/transform": "3.10.6",
  elysia: "2.0.0-rc.7",
  hono: "5.0.1",
  "@nestjs/core": "12.6.3",
  "@nestjs/common": "12.6.3",
  "@nestjs/platform-express": "12.6.3",
  "reflect-metadata": "0.2.2",
  rxjs: "7.8.2",
} as const;

const QUICK = Bun.env.BENCH_QUICK === "1";
const SAMPLES = Number(Bun.env.BENCH_SAMPLES ?? (QUICK ? 1 : 5));
const DURATION_SECONDS = Number(Bun.env.BENCH_DURATION ?? (QUICK ? 1 : 1.5));
const WARMUP_SECONDS = Number(Bun.env.BENCH_WARMUP ?? (QUICK ? 0.5 : 1));
const CONCURRENCY = (Bun.env.BENCH_CONCURRENCY ?? (QUICK ? "10" : "10,50,100,1000"))
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);
// c=1000 每次 oha 占用 1000 个客户端临时端口；Windows 默认范围仅 16384。
// 通过减少高并发采样数并按批等待 TIME_WAIT 过期，避免 socket 缓冲区耗尽（10055）。
const HEAVY_CONCURRENCY_FLOOR = 1000;
const HEAVY_SAMPLES = Number(Bun.env.BENCH_HEAVY_SAMPLES ?? (QUICK ? 0 : 2));
const HEAVY_BATCH = Number(Bun.env.BENCH_HEAVY_BATCH ?? 12);
const HEAVY_COOLDOWN_MS = Number(Bun.env.BENCH_HEAVY_COOLDOWN_MS ?? 250_000);

if (!Number.isInteger(SAMPLES) || SAMPLES < 1)
  throw new Error("BENCH_SAMPLES must be a positive integer.");
if (!(DURATION_SECONDS > 0)) throw new Error("BENCH_DURATION must be a positive number.");
if (!(WARMUP_SECONDS >= 0)) throw new Error("BENCH_WARMUP must be a non-negative number.");
if (CONCURRENCY.length === 0) throw new Error("BENCH_CONCURRENCY must contain positive integers.");
if (!Number.isInteger(HEAVY_SAMPLES) || HEAVY_SAMPLES < 0 || HEAVY_SAMPLES > SAMPLES)
  throw new Error("BENCH_HEAVY_SAMPLES must be an integer between 0 and BENCH_SAMPLES.");
if (!Number.isInteger(HEAVY_BATCH) || HEAVY_BATCH < 1)
  throw new Error("BENCH_HEAVY_BATCH must be a positive integer.");
if (!(HEAVY_COOLDOWN_MS >= 0)) throw new Error("BENCH_HEAVY_COOLDOWN_MS must be non-negative.");

const oha = Bun.which("oha");
if (!oha)
  throw new Error("oha is required for the benchmark. Install it and ensure it is on PATH.");

const repoRoot = resolve(import.meta.dir, "../../..");
const workDir = join(tmpdir(), `sunx-http-bench-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const serversDir = join(workDir, "servers");
await mkdir(serversDir, { recursive: true });

interface Workload {
  readonly key: string;
  readonly name: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: string;
}

const WORKLOADS: readonly Workload[] = [
  { key: "json", name: "GET JSON", method: "GET", path: "/json" },
  { key: "params", name: "GET route params", method: "GET", path: "/users/123" },
  {
    key: "post",
    name: "POST JSON",
    method: "POST",
    path: "/echo",
    body: JSON.stringify({ name: "bench" }),
  },
  { key: "middleware", name: "GET + 3 middleware", method: "GET", path: "/mw" },
];

interface Framework {
  readonly key: string;
  readonly label: string;
  readonly file: string;
  args: string[];
  version: string;
  readyMs?: number;
}

const frameworks: Framework[] = [
  { key: "native", label: "Bun.serve", file: "native.ts", args: [], version: `Bun ${Bun.version}` },
  { key: "sunx", label: "@sunxjs/http", file: "sunx.ts", args: [], version: "workspace" },
  { key: "dunx", label: "@dunx/http", file: "dunx.ts", args: [], version: PINNED["@dunx/http"] },
  { key: "elysia", label: "ElysiaJS", file: "elysia.ts", args: [], version: PINNED.elysia },
  { key: "hono", label: "Hono", file: "hono.ts", args: [], version: PINNED.hono },
  {
    key: "nest",
    label: "NestJS (Express)",
    file: "nest.ts",
    args: ["--tsconfig-override", join(workDir, "nest.tsconfig.json")],
    version: PINNED["@nestjs/core"],
  },
];

const jsonFixture = JSON.stringify(
  {
    name: "sunx-http-bench",
    private: true,
    type: "module",
    dependencies: PINNED,
  },
  null,
  2,
);

await Bun.write(join(workDir, "package.json"), jsonFixture + "\n");
console.log(`Installing pinned third-party frameworks in ${workDir}`);
{
  const install = Bun.spawn(["bun", "install", "--exact"], {
    cwd: workDir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(install.stdout as ReadableStream<Uint8Array>).text(),
    new Response(install.stderr as ReadableStream<Uint8Array>).text(),
    install.exited,
  ]);
  if (code !== 0) throw new Error(`bun install failed (${code})\n${stdout}\n${stderr}`);
}

async function installedVersion(name: keyof typeof PINNED): Promise<string> {
  const file = Bun.file(join(workDir, "node_modules", ...name.split("/"), "package.json"));
  return ((await file.json()) as { version: string }).version;
}

for (const framework of frameworks) {
  if (framework.key === "dunx") framework.version = await installedVersion("@dunx/http");
  if (framework.key === "elysia") framework.version = await installedVersion("elysia");
  if (framework.key === "hono") framework.version = await installedVersion("hono");
  if (framework.key === "nest") framework.version = await installedVersion("@nestjs/core");
}

const coreUrl = pathToFileURL(join(repoRoot, "packages/core/index.ts")).href;
const httpUrl = pathToFileURL(join(repoRoot, "packages/http/index.ts")).href;
const sunxPreload = join(repoRoot, "packages/transform/src/preload.ts").replace(/\\/g, "/");

await Bun.write(join(serversDir, "native.ts"), nativeServer());
await Bun.write(join(serversDir, "sunx.ts"), sunxServer(coreUrl, httpUrl));
await Bun.write(join(serversDir, "dunx.ts"), dunxServer());
await Bun.write(join(serversDir, "elysia.ts"), elysiaServer());
await Bun.write(join(serversDir, "hono.ts"), honoServer());
await Bun.write(join(serversDir, "nest.ts"), nestServer());
await Bun.write(
  join(workDir, "nest.tsconfig.json"),
  JSON.stringify({
    compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true },
  }),
);

frameworks[1]!.args = ["--preload", sunxPreload];
frameworks[2]!.args = ["--preload", "@dunx/transform/preload"];

interface OhaSample {
  readonly rps: number;
  /** 高并发下 oha 可能没有可用延迟样本，此时为 null。 */
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly requests: number;
  readonly errors: number;
  readonly errorRate: number;
  readonly successRate: number;
}

interface RunningServer {
  readonly framework: Framework;
  readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly url: string;
  readonly readyMs: number;
  readonly stderr: () => string;
}

interface ProcessMemory {
  /** 当前常驻集（Working Set / VmRSS）。 */
  readonly rssBytes: number;
  /** 进程启动以来的峰值常驻集（PeakWorkingSet / VmHWM）。 */
  readonly peakBytes: number;
}

/** 读取被测进程的 RSS 与峰值 RSS；无法读取时返回 undefined，不中断基准。 */
async function readProcessMemory(pid: number): Promise<ProcessMemory | undefined> {
  try {
    if (process.platform === "win32") {
      const child = Bun.spawn({
        cmd: [
          "powershell",
          "-NoProfile",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; "$($p.WorkingSet64) $($p.PeakWorkingSet64)"`,
        ],
        stdout: "pipe",
        stderr: "ignore",
      });
      const [stdout, code] = await Promise.all([
        new Response(child.stdout as ReadableStream<Uint8Array>).text(),
        child.exited,
      ]);
      if (code !== 0) return undefined;
      const [rss, peak] = stdout.trim().split(/\s+/).map(Number);
      if (!Number.isFinite(rss) || !Number.isFinite(peak)) return undefined;
      return { rssBytes: rss!, peakBytes: peak! };
    }
    if (process.platform === "linux") {
      const status = await Bun.file(`/proc/${pid}/status`).text();
      const rss = Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1]);
      const peak = Number(/VmHWM:\s+(\d+) kB/.exec(status)?.[1]);
      if (!Number.isFinite(rss) || !Number.isFinite(peak)) return undefined;
      return { rssBytes: rss * 1024, peakBytes: peak * 1024 };
    }
    const child = Bun.spawn({
      cmd: ["ps", "-o", "rss=", "-p", String(pid)],
      stdout: "pipe",
      stderr: "ignore",
    });
    const [stdout, code] = await Promise.all([
      new Response(child.stdout as ReadableStream<Uint8Array>).text(),
      child.exited,
    ]);
    const rss = Number(stdout.trim()) * 1024;
    if (code !== 0 || !Number.isFinite(rss)) return undefined;
    return { rssBytes: rss, peakBytes: rss };
  } catch {
    return undefined;
  }
}

async function startServer(framework: Framework): Promise<RunningServer> {
  const started = performance.now();
  const child = Bun.spawn({
    cmd: [process.execPath, ...framework.args, join(serversDir, framework.file)],
    cwd: workDir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
  });
  let stdout = "";
  let stderr = "";
  let url: string | undefined;

  const pump = async (
    stream: ReadableStream<Uint8Array> | undefined,
    sink: (chunk: string) => void,
  ) => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      sink(decoder.decode(value, { stream: true }));
    }
  };

  void pump(child.stdout, (chunk) => {
    stdout += chunk;
    const match = stdout.match(/READY (http:\/\/\S+)/);
    if (match && url === undefined) url = match[1]!.replace(/\/$/, "");
  });
  void pump(child.stderr, (chunk) => {
    stderr += chunk;
  });

  const deadline = Date.now() + 20_000;
  while (url === undefined) {
    if (child.exitCode !== null) {
      throw new Error(
        `${framework.label} exited before READY (code ${child.exitCode})\n${stderr}\n${stdout}`,
      );
    }
    if (Date.now() > deadline) {
      child.kill(9);
      throw new Error(`${framework.label} did not become ready in 20s\n${stderr}\n${stdout}`);
    }
    await Bun.sleep(10);
  }

  const readyMs = performance.now() - started;
  framework.readyMs ??= readyMs;
  return { framework, child, url, readyMs, stderr: () => stderr };
}

async function stopServer(server: RunningServer): Promise<void> {
  try {
    server.child.kill();
  } catch {
    /* already exited */
  }
  const stopped = await Promise.race([
    server.child.exited.then(() => true),
    Bun.sleep(3_000).then(() => false),
  ]);
  if (!stopped) {
    try {
      server.child.kill(9);
    } catch {
      /* already exited */
    }
    await server.child.exited;
  }
}

async function validate(server: RunningServer): Promise<void> {
  const expectations: Readonly<Record<string, { body: string; middleware?: boolean }>> = {
    json: { body: JSON.stringify({ ok: true }) },
    params: { body: JSON.stringify({ id: "123" }) },
    post: { body: JSON.stringify({ name: "bench" }) },
    middleware: { body: JSON.stringify({ ok: true, mw: 3 }), middleware: true },
  };
  for (const workload of WORKLOADS) {
    const response = await fetch(server.url + workload.path, {
      method: workload.method,
      ...(workload.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: workload.body,
          }),
    });
    const body = await response.text();
    const expected = expectations[workload.key]!;
    if (response.status !== 200 || body !== expected.body) {
      throw new Error(
        `${server.framework.label} ${workload.name} returned ${response.status} ${body}`,
      );
    }
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
      throw new Error(`${server.framework.label} ${workload.name} did not return JSON.`);
    }
    if (expected.middleware) {
      for (const index of [1, 2, 3]) {
        if (response.headers.get(`x-mw-${index}`) !== "1") {
          throw new Error(`${server.framework.label} ${workload.name} missed x-mw-${index}.`);
        }
      }
    }
  }
}

interface OhaReport {
  readonly summary: { readonly successRate: number };
  readonly metrics: {
    readonly requests_per_sec: number;
    readonly latency_ms: {
      readonly p50: number | null;
      readonly p95: number | null;
      readonly p99: number | null;
    };
  };
  readonly statusCodeDistribution?: Readonly<Record<string, number>>;
  readonly errorDistribution?: Readonly<Record<string, number>>;
}

async function runOha(
  server: RunningServer,
  workload: Workload,
  concurrency: number,
  seconds: number,
): Promise<OhaSample> {
  const args = [
    oha!,
    "-z",
    `${seconds}s`,
    "-c",
    String(concurrency),
    "--no-tui",
    "--output-format",
    "json",
    "--disable-compression",
    "-w",
  ];
  if (workload.method === "POST") {
    args.push("-m", "POST", "-H", "content-type: application/json", "-d", workload.body!);
  }
  args.push(server.url + workload.path);

  const child = Bun.spawn({
    cmd: args,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout as ReadableStream<Uint8Array>).text(),
    new Response(child.stderr as ReadableStream<Uint8Array>).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `oha failed (${code}) for ${server.framework.label} ${workload.name}\n${stderr}`,
    );
  const report = JSON.parse(stdout) as OhaReport;

  const statuses = report.statusCodeDistribution ?? {};
  const failureDistribution = report.errorDistribution ?? {};
  let requests = 0;
  let errors = 0;
  for (const [status, count] of Object.entries(statuses)) {
    requests += count;
    if (status !== "200") errors += count;
  }
  for (const count of Object.values(failureDistribution)) {
    requests += count;
    errors += count;
  }
  if (
    !requests ||
    !Number.isFinite(report.metrics.requests_per_sec) ||
    report.metrics.requests_per_sec <= 0
  ) {
    throw new Error(`No usable measurements for ${server.framework.label} ${workload.name}.`);
  }

  return {
    rps: report.metrics.requests_per_sec,
    p50: report.metrics.latency_ms.p50 ?? null,
    p95: report.metrics.latency_ms.p95 ?? null,
    p99: report.metrics.latency_ms.p99 ?? null,
    requests,
    errors,
    errorRate: errors / requests,
    successRate: report.summary.successRate,
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function medianOrNull(values: readonly (number | null | undefined)[]): number | null {
  const finite = values.filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  return finite.length === 0 ? null : median(finite);
}

function rotate<T>(values: readonly T[], offset: number): T[] {
  const index = ((offset % values.length) + values.length) % values.length;
  return [...values.slice(index), ...values.slice(0, index)];
}

interface SummaryRow {
  readonly framework: string;
  readonly workload: string;
  readonly concurrency: number;
  readonly rps: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly errorRate: number;
  readonly requests: number;
  relativeToNative?: number;
}

interface SampleRow extends OhaSample {
  readonly framework: string;
  readonly workload: string;
  readonly concurrency: number;
  readonly sample: number;
}

interface MemorySampleRow {
  readonly framework: string;
  readonly sample: number;
  readonly readyBytes: number;
  readonly peakBytes: number;
}

const samples: SampleRow[] = [];
const memorySamples: MemorySampleRow[] = [];
let heavyRuns = 0;

async function beforeHeavyMeasurement(concurrency: number): Promise<void> {
  if (concurrency < HEAVY_CONCURRENCY_FLOOR) return;
  if (heavyRuns % HEAVY_BATCH === 0) {
    console.log(
      `[cooldown] waiting ${Math.round(HEAVY_COOLDOWN_MS / 1000)}s for TIME_WAIT ports before c=${concurrency} batch...`,
    );
    await Bun.sleep(HEAVY_COOLDOWN_MS);
  }
  heavyRuns += 1;
}
const ohaVersion = await capture([oha!, "--version"]);

// 每轮轮换框架顺序；同机只保留一个服务进程，避免闲置实例干扰测量。
for (let sample = 0; sample < SAMPLES; sample++) {
  for (const framework of rotate(frameworks, sample)) {
    const server = await startServer(framework);
    try {
      await validate(server);
      console.log(
        `[${sample + 1}/${SAMPLES}] ${framework.label} ${framework.version}: ${server.url}`,
      );
      const readyMemory = await readProcessMemory(server.child.pid);
      for (const workload of WORKLOADS) {
        if (WARMUP_SECONDS > 0)
          await runOha(server, workload, Math.min(...CONCURRENCY), WARMUP_SECONDS);
        for (const concurrency of CONCURRENCY) {
          if (concurrency >= HEAVY_CONCURRENCY_FLOOR && sample >= HEAVY_SAMPLES) continue;
          await beforeHeavyMeasurement(concurrency);
          const result = await runOha(server, workload, concurrency, DURATION_SECONDS);
          samples.push({
            ...result,
            framework: framework.key,
            workload: workload.key,
            concurrency,
            sample,
          });
        }
      }
      const finalMemory = await readProcessMemory(server.child.pid);
      if (readyMemory && finalMemory) {
        memorySamples.push({
          framework: framework.key,
          sample,
          readyBytes: readyMemory.rssBytes,
          peakBytes: Math.max(readyMemory.peakBytes, finalMemory.peakBytes, finalMemory.rssBytes),
        });
      }
    } finally {
      await stopServer(server);
    }
  }
}

const summary: SummaryRow[] = [];
for (const workload of WORKLOADS) {
  for (const concurrency of CONCURRENCY) {
    for (const framework of frameworks) {
      const rows = samples.filter(
        (sample) =>
          sample.framework === framework.key &&
          sample.workload === workload.key &&
          sample.concurrency === concurrency,
      );
      if (rows.length === 0) continue;
      const requests = rows.reduce((total, row) => total + row.requests, 0);
      const errors = rows.reduce((total, row) => total + row.errors, 0);
      summary.push({
        framework: framework.key,
        workload: workload.key,
        concurrency,
        rps: median(rows.map((row) => row.rps)),
        p50: medianOrNull(rows.map((row) => row.p50)),
        p95: medianOrNull(rows.map((row) => row.p95)),
        p99: medianOrNull(rows.map((row) => row.p99)),
        errorRate: requests === 0 ? 0 : errors / requests,
        requests,
      });
    }
  }
}

// 同机负载生成器会受后台负载影响；相对 native 的配对比值比绝对 req/s 更稳定。
for (const row of summary) {
  const native = summary.find(
    (candidate) =>
      candidate.workload === row.workload &&
      candidate.concurrency === row.concurrency &&
      candidate.framework === "native",
  );
  if (native && native.rps > 0) row.relativeToNative = row.rps / native.rps;
}

const meta = {
  date: new Date().toISOString(),
  bun: Bun.version,
  oha: ohaVersion.trim(),
  platform: platform(),
  release: release(),
  arch: arch(),
  cpu: cpus()[0]?.model ?? "unknown",
  logicalCpus: cpus().length,
  totalMemoryBytes: totalmem(),
  config: {
    samples: SAMPLES,
    durationSeconds: DURATION_SECONDS,
    warmupSeconds: WARMUP_SECONDS,
    concurrency: CONCURRENCY,
    heavySamples: HEAVY_SAMPLES,
    heavyBatch: HEAVY_BATCH,
    heavyCooldownMs: HEAVY_COOLDOWN_MS,
    host: "127.0.0.1:0",
    httpVersion: "HTTP/1.1 keep-alive",
  },
  versions: {
    "@sunxjs/http": "workspace (pre-1.0)",
    "@sunxjs/core": "workspace (pre-1.0)",
    ...PINNED,
    bun: Bun.version,
    oha: ohaVersion.trim(),
  },
  startupMs: Object.fromEntries(
    frameworks.map((framework) => [framework.key, framework.readyMs ?? null]),
  ),
  memory: frameworks.flatMap((framework) => {
    const rows = memorySamples.filter((row) => row.framework === framework.key);
    if (rows.length === 0) return [];
    return [
      {
        framework: framework.key,
        readyMiB: median(rows.map((row) => row.readyBytes)) / 1024 ** 2,
        // 峰值取所有采样中的最大值，避免未运行 c=1000 的采样稀释。
        peakMiB: Math.max(...rows.map((row) => row.peakBytes)) / 1024 ** 2,
        samples: rows.length,
      },
    ];
  }),
  summary,
  samples,
};

if (Bun.argv.includes("--update-docs")) {
  if (
    QUICK ||
    SAMPLES < 3 ||
    HEAVY_SAMPLES < 1 ||
    CONCURRENCY.join(",") !== "10,50,100,1000" ||
    summary.some((row) => row.errorRate !== 0)
  ) {
    const bad = summary.filter((row) => row.errorRate !== 0);
    if (bad.length > 0) {
      console.error(
        `[update-docs] rejected: ${bad.length} summary rows have non-zero error rates.`,
      );
      for (const row of bad) {
        console.error(
          `  ${row.framework} ${row.workload} c=${row.concurrency}: ${(row.errorRate * 100).toFixed(3)}% (${row.requests} requests)`,
        );
      }
    }
    // 保留被拒绝运行的完整证据，避免护栏失败时无处诊断（不改变任何测量或汇总逻辑）。
    await Bun.write(join(workDir, "results.json"), JSON.stringify(meta, null, 2) + "\n");
    throw new Error(
      "Publish a full, error-free benchmark with c=10/50/100/1000, at least 3 samples, and at least 1 heavy-concurrency sample.",
    );
  }
  const snapshot = {
    ...meta,
    samples: undefined,
    frameworks: frameworks.map(({ key, label, version }) => ({ key, label, version })),
  };
  await Bun.write(
    join(repoRoot, "docs/components/http-benchmark.json"),
    JSON.stringify(snapshot, null, 2) + "\n",
  );
}
const markdown = renderMarkdown(meta);
await Bun.write(join(workDir, "results.json"), JSON.stringify(meta, null, 2) + "\n");
await Bun.write(join(workDir, "results.md"), markdown + "\n");
console.log(`\n${markdown}`);
console.log(`\nArtifacts: ${join(workDir, "results.json")}`);
console.log(`           ${join(workDir, "results.md")}`);

async function capture(cmd: readonly string[]): Promise<string> {
  const child = Bun.spawn({
    cmd: [...cmd],
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout as ReadableStream<Uint8Array>).text(),
    new Response(child.stderr as ReadableStream<Uint8Array>).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`Command failed (${code}): ${cmd.join(" ")}\n${stderr}`);
  return stdout || stderr;
}

function renderMarkdown(meta: {
  readonly date: string;
  readonly bun: string;
  readonly oha: string;
  readonly platform: string;
  readonly release: string;
  readonly arch: string;
  readonly cpu: string;
  readonly logicalCpus: number;
  readonly totalMemoryBytes: number;
  readonly config: {
    readonly samples: number;
    readonly durationSeconds: number;
    readonly warmupSeconds: number;
    readonly concurrency: readonly number[];
    readonly heavySamples?: number;
    readonly host: string;
    readonly httpVersion: string;
  };
  readonly versions: Readonly<Record<string, string>>;
  readonly startupMs: Readonly<Record<string, number | null>>;
  readonly memory: readonly {
    readonly framework: string;
    readonly readyMiB: number;
    readonly peakMiB: number;
    readonly samples: number;
  }[];
  readonly summary: readonly SummaryRow[];
}): string {
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const decimals = (value: number | null, digits = 3) =>
    value === null ? "n/a" : value.toFixed(digits);
  const frameworkLabel = (key: string) => {
    const framework = frameworks.find((candidate) => candidate.key === key);
    return framework ? `${framework.label} ${framework.version}` : key;
  };
  const workloadLabel = (key: string) =>
    WORKLOADS.find((workload) => workload.key === key)?.name ?? key;

  const lines = [
    "# Sunx HTTP framework benchmark",
    "",
    `- 日期: ${meta.date}`,
    `- 机器: ${meta.platform} ${meta.release} ${meta.arch}, ${meta.logicalCpus} logical CPUs, ${(meta.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB`,
    `- CPU: ${meta.cpu}`,
    `- Bun: ${meta.bun}`,
    `- oha: ${meta.oha}`,
    `- 版本: ${Object.entries(meta.versions)
      .map(([name, version]) => `${name}=${version}`)
      .join(", ")}`,
    `- 配置: ${meta.config.samples} samples × ${meta.config.durationSeconds}s, warmup ${meta.config.warmupSeconds}s, concurrency ${meta.config.concurrency.join("/")}${meta.config.heavySamples === undefined ? "" : `（c≥1000 使用 ${meta.config.heavySamples} 个采样）`}, ${meta.config.host}, ${meta.config.httpVersion}`,
    `- 启动到 READY（单次观测，不参与吞吐统计）: ${Object.entries(meta.startupMs)
      .map(([key, value]) => `${key}=${value === null ? "n/a" : `${value.toFixed(0)}ms`}`)
      .join(", ")}`,
    "",
    "## Startup / shutdown / differences",
    "",
    "| Framework | Startup | Shutdown | DI | Middleware | Default logging |",
    "|---|---|---|---|---|---|",
    "| Bun.serve | `Bun.serve({ routes, fetch })` | `server.stop(false)` on SIGTERM | 无 | 手工组合 3 层包装 | 无 |",
    "| @sunxjs/http | `createApp().init()/start()`，`HttpModule` bootstrap 构建路由表 | `app.stop()` drain + `app.close()` | Core 模块/构造注入 | `HttpMiddleware`，Controller 级 3 层 | 应用 Logger 默认 silent；启动一条 info |",
    "| @dunx/http | `HttpFactory.create()` 编译 DI/路由，`listen(0)` | `app.shutdown()` | @dunx/core DI | `Middleware`，模块级 3 层 | 评测关闭 requestLogging/bootLogging |",
    "| NestJS (Express) | `NestFactory.create()` + `app.listen(0)` | `app.close()` | Nest 模块/Controller DI | `MiddlewareConsumer.apply`，仅 /mw 三层 | `logger: false` |",
    "| ElysiaJS 2 RC | `new Elysia()` 链式注册，`listen({ port, hostname })` | `app.stop()` | 无容器（插件/装饰器） | 路由级 `afterHandle` ×3，非 next 风格 | 无 |",
    "| Hono | `new Hono()`，`Bun.serve({ fetch: app.fetch })` | `server.stop(false)` | 无 | `app.use` 3 层 next 中间件 | 无 |",
    "",
    "## Results",
    "",
    `每个单元是 ${meta.config.samples} 次采样的中位数（c≥1000 为 ${meta.config.heavySamples ?? meta.config.samples} 次）；错误率按全部测量请求汇总。`,
    "",
    "| Workload | Concurrency | Framework | req/s (median) | vs native | p50 ms | p95 ms | p99 ms | error rate |",
    "|---|---:|---|---:|---:|---:|---:|---:|---:|",
  ];

  for (const workload of WORKLOADS) {
    for (const concurrency of meta.config.concurrency) {
      for (const framework of frameworks) {
        const row = meta.summary.find(
          (candidate) =>
            candidate.workload === workload.key &&
            candidate.concurrency === concurrency &&
            candidate.framework === framework.key,
        );
        if (!row) continue;
        lines.push(
          `| ${workloadLabel(workload.key)} | ${concurrency} | ${frameworkLabel(framework.key)} | ${number.format(row.rps)} | ${((row.relativeToNative ?? 1) * 100).toFixed(0)}% | ${decimals(row.p50)} | ${decimals(row.p95)} | ${decimals(row.p99)} | ${(row.errorRate * 100).toFixed(3)}% |`,
        );
      }
    }
  }

  lines.push(
    "",
    "## Memory (RSS)",
    "",
    `数值来自 ${meta.config.samples} 次独立服务进程；Ready 取中位数，Peak 取所有采样中的最大值（含 c≥1000）。`,
    "",
    "| Framework | Ready MiB | Peak MiB |",
    "|---|---:|---:|",
  );
  for (const row of meta.memory) {
    lines.push(
      `| ${frameworkLabel(row.framework)} | ${row.readyMiB.toFixed(1)} | ${row.peakMiB.toFixed(1)} |`,
    );
  }

  lines.push(
    "",
    "## Fairness / limitations",
    "",
    "- 本机 loopback、HTTP/1.1 keep-alive、无 TLS、无压缩；请求/响应都是极小 JSON，不包含数据库或外部 I/O。结果只测量框架在该配置下的运行时开销，不能外推为整体框架性能。",
    "- 同机仅启动一个被测服务，每轮轮换框架顺序。没有 CPU pinning，oha 与服务器同机竞争 CPU，微小差异不代表稳定排名。c=100/1000 时单个 oha 进程可能先于服务端饱和，吞吐绝对值主要反映负载生成器上限。",
    "- 内存为操作系统 RSS，包含 Bun 运行时、框架与已加载依赖的常驻集；Ready 在启动与响应校验后读取，Peak 使用 OS 峰值计数器（Windows PeakWorkingSet64 / Linux VmHWM，macOS 取观测最大值）。GC 时机与分配器策略会影响结果，不能外推为堆内存或生产容量。",
    "- 校验所有响应的状态码、JSON 字节、Content-Type 及 /mw 的三个响应头。Nest 使用默认 Express 适配器解析请求体并序列化 Controller 返回的对象；其他处理器手工构造 JSON Response。结果包含相应适配器成本，不是单测路由器。",
    "- Nest 使用 Bun 运行（非 Node.js），仅 /mw 通过三个设置响应头后调用 next() 的 Express 中间件，关闭 Nest 日志。",
    "- 中间件请求：native/sunx/dunx/Hono 都是 next 风格的三层包装；Elysia 2 的路由钩子不是 next 风格，等价实现是 3 个 route-local `afterHandle`（`beforeHandle` 留空），因此中间件成本的含义不同。",
    "- dunx 关闭了默认的 `requestLogging` 和 `bootLogging`（否则会包含日志/trace 开销），sunx 关闭请求超时计时器（`timeout: 0`）以匹配其他没有超时器的框架。Elysia 使用固定的 RC 版本，不代表稳定版。",
    "- Sunx、dunx 启动时包含 DI/模块初始化；Elysia 也有插件注册；Hono 和原生 Bun.serve 没有 DI。请求阶段不解析 Scoped 服务，因此 DI 只影响启动，不影响这些请求吞吐。",
    "- 请求日志默认值不同：dunx 默认开启 request logging（本评测关闭），sunx 的应用 Logger 默认 silent 且只记录一条启动日志，Hono/Elysia/原生没有默认请求日志。",
    "- 中间件函数形态不同：Elysia 用 3 个路由级 `afterHandle` 表达同样的三个响应头，但不存在 next() 链；其成本含义不能与其他框架的 3 层包装逐指令比较。",
    "- 版本与机器绑定；升级 Bun/依赖、换操作系统、改变容器/CPU 限制或并发模型都会改变结果。",
  );
  return lines.join("\n");
}

function nativeServer(): string {
  return `const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

function wrap(index: number, next: (request: Request) => Promise<Response> | Response) {
  return async (request: Request) => {
    const response = await next(request);
    response.headers.set("x-mw-" + index, "1");
    return response;
  };
}

const middlewareHandler = wrap(3, wrap(2, wrap(1, () => json({ ok: true, mw: 3 }))));

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/json": { GET: () => json({ ok: true }) },
    "/users/:id": { GET: (request) => json({ id: (request as Request & { params: { id: string } }).params.id }) },
    "/echo": { POST: async (request) => {
      const body = await request.json() as { name: string };
      return json({ name: body.name });
    } },
    "/mw": { GET: middlewareHandler },
  },
  fetch: () => new Response("Not Found", { status: 404 }),
});

console.log("READY " + server.url.href);
process.on("SIGTERM", async () => { await server.stop(false); process.exit(0); });
`;
}

function sunxServer(coreUrl: string, httpUrl: string): string {
  return `import { createApp, defineModule } from ${JSON.stringify(coreUrl)};
import {
  Controller,
  Get,
  HttpModule,
  HttpServer,
  Post,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from ${JSON.stringify(httpUrl)};

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

@Controller("/")
class BenchController {
  @Get("/json")
  json() { return json({ ok: true }); }

  @Get("/users/:id")
  user(ctx: HttpContext<{ id: string }>) { return json({ id: ctx.params.id }); }

  @Post("/echo")
  async echo(ctx: HttpContext) {
    const body = await ctx.request.json() as { name: string };
    return json({ name: body.name });
  }
}

@Controller("/mw")
class MiddlewareController {
  @Get("/")
  index() { return json({ ok: true, mw: 3 }); }
}

class Mw1 implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext) {
    const response = await next();
    response.headers.set("x-mw-1", "1");
    return response;
  }
}

class Mw2 implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext) {
    const response = await next();
    response.headers.set("x-mw-2", "1");
    return response;
  }
}

class Mw3 implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext) {
    const response = await next();
    response.headers.set("x-mw-3", "1");
    return response;
  }
}

const feature = defineModule({ name: "Bench", providers: [BenchController, MiddlewareController, Mw1, Mw2, Mw3] });
const middleware = [
  { middleware: Mw1, module: feature },
  { middleware: Mw2, module: feature },
  { middleware: Mw3, module: feature },
] as const;
const http = HttpModule.forRoot({
  controllers: [
    { controller: BenchController, module: feature },
    { controller: MiddlewareController, module: feature, middleware },
  ],
  server: { port: 0, hostname: "127.0.0.1" },
  timeout: 0,
});
const app = createApp({ name: "Root", imports: [feature, http] });

await app.init();
await app.start();
const server = app.get(HttpServer);
console.log("READY " + server.url);

process.on("SIGTERM", async () => {
  try { await app.stop(); } catch {}
  await app.close();
  process.exit(0);
});
`;
}

function dunxServer(): string {
  return `import { Module } from "@dunx/core";
import {
  Controller,
  Get,
  HttpFactory,
  Post,
  type Input,
  type Middleware,
  type Next,
  type RouteContext,
} from "@dunx/http";

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

@Controller("/")
class BenchController {
  @Get("/json")
  json() { return json({ ok: true }); }

  @Get("/users/:id")
  user(input: Input) {
    const params = input.req.params as { id: string };
    return json({ id: params.id });
  }

  @Post("/echo")
  async echo(input: Input) {
    const body = await input.req.json() as { name: string };
    return json({ name: body.name });
  }
}

@Controller("/mw")
class MiddlewareController {
  @Get("/")
  index() { return json({ ok: true, mw: 3 }); }
}

class Mw1 implements Middleware {
  async handle(_req: Request, _ctx: RouteContext, next: Next) {
    const response = await next();
    response.headers.set("x-mw-1", "1");
    return response;
  }
}

class Mw2 implements Middleware {
  async handle(_req: Request, _ctx: RouteContext, next: Next) {
    const response = await next();
    response.headers.set("x-mw-2", "1");
    return response;
  }
}

class Mw3 implements Middleware {
  async handle(_req: Request, _ctx: RouteContext, next: Next) {
    const response = await next();
    response.headers.set("x-mw-3", "1");
    return response;
  }
}

@Module({ controllers: [BenchController] })
class BenchModule {}

@Module({
  controllers: [MiddlewareController],
  providers: [Mw1, Mw2, Mw3],
  middleware: [Mw1, Mw2, Mw3],
})
class MiddlewareModule {}

@Module({ imports: [BenchModule, MiddlewareModule] })
class AppModule {}

const app = await HttpFactory.create(AppModule, {
  port: 0,
  hostname: "127.0.0.1",
  requestLogging: false,
  bootLogging: false,
});
const url = await app.listen(0);
console.log("READY " + url);

process.on("SIGTERM", async () => {
  try { await app.shutdown(); } catch {}
  process.exit(0);
});
`;
}

function elysiaServer(): string {
  return `import { Elysia } from "elysia";

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

const after1 = ({ set }: { set: { headers: Record<string, string> } }) => { set.headers["x-mw-1"] = "1"; };
const after2 = ({ set }: { set: { headers: Record<string, string> } }) => { set.headers["x-mw-2"] = "1"; };
const after3 = ({ set }: { set: { headers: Record<string, string> } }) => { set.headers["x-mw-3"] = "1"; };

const app = new Elysia()
  .get("/json", () => json({ ok: true }))
  .get("/users/:id", ({ params }) => json({ id: params.id }))
  .post("/echo", async ({ request }) => {
    const body = await request.json() as { name: string };
    return json({ name: body.name });
  })
  .get(
    "/mw",
    { afterHandle: [after1, after2, after3] },
    () => json({ ok: true, mw: 3 }),
  );

app.listen({ port: 0, hostname: "127.0.0.1" });
console.log("READY " + app.server!.url.href);

process.on("SIGTERM", () => { app.stop(); process.exit(0); });
`;
}

function nestServer(): string {
  return `import "reflect-metadata";
import { Body, Controller, Get, HttpCode, Module, Param, Post, RequestMethod } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

@Controller()
class BenchController {
  @Get("json") json() { return { ok: true }; }
  @Get("users/:id") user(@Param("id") id: string) { return { id }; }
  @Post("echo") @HttpCode(200) echo(@Body() body: { name: string }) { return { name: body.name }; }
  @Get("mw") mw() { return { ok: true, mw: 3 }; }
}

@Module({ controllers: [BenchController] })
class AppModule {
  configure(consumer) {
    const layers = [1, 2, 3].map(i => (_req, res, next) => {
      res.setHeader("x-mw-" + i, "1");
      next();
    });
    consumer.apply(...layers).forRoutes({ path: "mw", method: RequestMethod.GET });
  }
}

const app = await NestFactory.create(AppModule, { logger: false });
await app.listen(0, "127.0.0.1");
console.log("READY " + await app.getUrl());
process.on("SIGTERM", async () => { await app.close(); process.exit(0); });
`;
}

function honoServer(): string {
  return `import { Hono } from "hono";

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

const app = new Hono();

app.use("/mw", async (context, next) => { await next(); context.header("x-mw-1", "1"); });
app.use("/mw", async (context, next) => { await next(); context.header("x-mw-2", "1"); });
app.use("/mw", async (context, next) => { await next(); context.header("x-mw-3", "1"); });

app.get("/json", () => json({ ok: true }));
app.get("/users/:id", (context) => json({ id: context.req.param("id") }));
app.post("/echo", async (context) => {
  const body = await context.req.json() as { name: string };
  return json({ name: body.name });
});
app.get("/mw", () => json({ ok: true, mw: 3 }));

const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
console.log("READY " + server.url.href);
process.on("SIGTERM", async () => { await server.stop(false); process.exit(0); });
`;
}
