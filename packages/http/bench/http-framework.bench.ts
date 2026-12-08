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
  elysia: "2.0.0-beta.32",
  hono: "4.13.22",
} as const;

const QUICK = Bun.env.BENCH_QUICK === "1";
const SAMPLES = Number(Bun.env.BENCH_SAMPLES ?? (QUICK ? 1 : 5));
const DURATION_SECONDS = Number(Bun.env.BENCH_DURATION ?? (QUICK ? 1 : 1.5));
const WARMUP_SECONDS = Number(Bun.env.BENCH_WARMUP ?? (QUICK ? 0.5 : 1));
const CONCURRENCY = (Bun.env.BENCH_CONCURRENCY ?? (QUICK ? "10" : "10,50"))
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);

if (!Number.isInteger(SAMPLES) || SAMPLES < 1)
  throw new Error("BENCH_SAMPLES must be a positive integer.");
if (!(DURATION_SECONDS > 0)) throw new Error("BENCH_DURATION must be a positive number.");
if (!(WARMUP_SECONDS >= 0)) throw new Error("BENCH_WARMUP must be a non-negative number.");
if (CONCURRENCY.length === 0) throw new Error("BENCH_CONCURRENCY must contain positive integers.");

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
  { key: "sunx", label: "@sunx/http", file: "sunx.ts", args: [], version: "workspace" },
  { key: "dunx", label: "@dunx/http", file: "dunx.ts", args: [], version: PINNED["@dunx/http"] },
  { key: "elysia", label: "ElysiaJS", file: "elysia.ts", args: [], version: PINNED.elysia },
  { key: "hono", label: "Hono", file: "hono.ts", args: [], version: PINNED.hono },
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
}

const coreUrl = pathToFileURL(join(repoRoot, "packages/core/index.ts")).href;
const httpUrl = pathToFileURL(join(repoRoot, "packages/http/index.ts")).href;
const sunxPreload = join(repoRoot, "packages/transform/src/preload.ts").replace(/\\/g, "/");

await Bun.write(join(serversDir, "native.ts"), nativeServer());
await Bun.write(join(serversDir, "sunx.ts"), sunxServer(coreUrl, httpUrl));
await Bun.write(join(serversDir, "dunx.ts"), dunxServer());
await Bun.write(join(serversDir, "elysia.ts"), elysiaServer());
await Bun.write(join(serversDir, "hono.ts"), honoServer());

frameworks[1]!.args = ["--preload", sunxPreload];
frameworks[2]!.args = ["--preload", "@dunx/transform/preload"];

interface OhaSample {
  readonly rps: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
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
  framework.readyMs = readyMs;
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
    readonly latency_ms: { readonly p50: number; readonly p95: number; readonly p99: number };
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
  requests = Math.max(requests, 1);

  return {
    rps: report.metrics.requests_per_sec,
    p50: report.metrics.latency_ms.p50,
    p95: report.metrics.latency_ms.p95,
    p99: report.metrics.latency_ms.p99,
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

function rotate<T>(values: readonly T[], offset: number): T[] {
  const index = ((offset % values.length) + values.length) % values.length;
  return [...values.slice(index), ...values.slice(0, index)];
}

interface SummaryRow {
  readonly framework: string;
  readonly workload: string;
  readonly concurrency: number;
  readonly rps: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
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

const samples: SampleRow[] = [];
const running: RunningServer[] = [];

try {
  console.log(`Starting ${frameworks.length} servers...`);
  for (const framework of frameworks) {
    const server = await startServer(framework);
    await validate(server);
    running.push(server);
    console.log(
      `  ${framework.label} ${framework.version} ready in ${server.readyMs.toFixed(0)} ms: ${server.url}`,
    );
  }

  const ohaVersion = await capture([oha!, "--version"]);
  const totalCombos = WORKLOADS.length * CONCURRENCY.length;

  // 每个路由先跑一轮，避免第一个工作负载承担进程/路由 JIT 与系统缓存冷启动成本。
  console.log(`\nGlobal warmup: ${WARMUP_SECONDS}s per route x ${running.length} servers`);
  for (const server of running) {
    for (const workload of WORKLOADS) {
      await runOha(server, workload, Math.min(...CONCURRENCY), WARMUP_SECONDS);
    }
  }

  let completed = 0;
  for (const [workloadIndex, workload] of WORKLOADS.entries()) {
    for (const [concurrencyIndex, concurrency] of CONCURRENCY.entries()) {
      const comboLabel = `${workload.name} c=${concurrency}`;
      process.stdout.write(`\n[${comboLabel}] warmup ${WARMUP_SECONDS}s x ${frameworks.length}`);
      for (const framework of frameworks)
        await runOha(frameworkServers(framework.key), workload, concurrency, WARMUP_SECONDS);

      for (let sample = 0; sample < SAMPLES; sample++) {
        const order = rotate(frameworks, sample + concurrencyIndex + workloadIndex);
        for (const framework of order) {
          const result = await runOha(
            frameworkServers(framework.key),
            workload,
            concurrency,
            DURATION_SECONDS,
          );
          samples.push({
            ...result,
            framework: framework.key,
            workload: workload.key,
            concurrency,
            sample,
          });
          process.stdout.write(
            `\n  ${framework.key}: ${Math.round(result.rps).toLocaleString("en-US")} req/s p95=${result.p95.toFixed(3)}ms`,
          );
        }
      }
      completed++;
      process.stdout.write(`\n[${completed}/${totalCombos}] ${comboLabel} done\n`);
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
          p50: median(rows.map((row) => row.p50)),
          p95: median(rows.map((row) => row.p95)),
          p99: median(rows.map((row) => row.p99)),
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
      host: "127.0.0.1:0",
      httpVersion: "HTTP/1.1 keep-alive",
    },
    versions: {
      "@sunx/http": "workspace (pre-1.0)",
      "@sunx/core": "workspace (pre-1.0)",
      "@dunx/core": PINNED["@dunx/core"],
      "@dunx/http": PINNED["@dunx/http"],
      "@dunx/transform": PINNED["@dunx/transform"],
      elysia: PINNED.elysia,
      hono: PINNED.hono,
      bun: Bun.version,
      oha: ohaVersion.trim(),
    },
    startupMs: Object.fromEntries(
      frameworks.map((framework) => [framework.key, framework.readyMs ?? null]),
    ),
    summary,
    samples,
  };

  const markdown = renderMarkdown(meta);
  await Bun.write(join(workDir, "results.json"), JSON.stringify(meta, null, 2) + "\n");
  await Bun.write(join(workDir, "results.md"), markdown + "\n");
  console.log(`\n${markdown}`);
  console.log(`\nArtifacts: ${join(workDir, "results.json")}`);
  console.log(`           ${join(workDir, "results.md")}`);
} finally {
  await Promise.all(running.map((server) => stopServer(server)));
}

function frameworkServers(key: string): RunningServer {
  const server = running.find((candidate) => candidate.framework.key === key);
  if (!server) throw new Error(`Server "${key}" is not running.`);
  return server;
}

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
    readonly host: string;
    readonly httpVersion: string;
  };
  readonly versions: Readonly<Record<string, string>>;
  readonly startupMs: Readonly<Record<string, number | null>>;
  readonly summary: readonly SummaryRow[];
}): string {
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const decimals = (value: number, digits = 3) => value.toFixed(digits);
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
    `- 配置: ${meta.config.samples} samples × ${meta.config.durationSeconds}s, warmup ${meta.config.warmupSeconds}s, concurrency ${meta.config.concurrency.join("/")}, ${meta.config.host}, ${meta.config.httpVersion}`,
    `- 启动到 READY（单次观测，不参与吞吐统计）: ${Object.entries(meta.startupMs)
      .map(([key, value]) => `${key}=${value === null ? "n/a" : `${value.toFixed(0)}ms`}`)
      .join(", ")}`,
    "",
    "## Startup / shutdown / differences",
    "",
    "| Framework | Startup | Shutdown | DI | Middleware | Default logging |",
    "|---|---|---|---|---|---|",
    "| Bun.serve | `Bun.serve({ routes, fetch })` | `server.stop(false)` on SIGTERM | 无 | 手工组合 3 层包装 | 无 |",
    "| @sunx/http | `createApp().init()/start()`，`HttpModule` bootstrap 构建路由表 | `app.stop()` drain + `app.close()` | Core 模块/构造注入 | `HttpMiddleware`，Controller 级 3 层 | 应用 Logger 默认 silent；启动一条 info |",
    "| @dunx/http | `HttpFactory.create()` 编译 DI/路由，`listen(0)` | `app.shutdown()` | @dunx/core DI | `Middleware`，模块级 3 层 | 评测关闭 requestLogging/bootLogging |",
    "| ElysiaJS 2 beta | `new Elysia()` 链式注册，`listen({ port, hostname })` | `app.stop()` | 无容器（插件/装饰器） | 路由级 `afterHandle` ×3，非 next 风格 | 无 |",
    "| Hono | `new Hono()`，`Bun.serve({ fetch: app.fetch })` | `server.stop(false)` | 无 | `app.use` 3 层 next 中间件 | 无 |",
    "",
    "## Results",
    "",
    `每个单元是 ${meta.config.samples} 次采样的中位数；错误率按全部测量请求汇总。`,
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
    "## Fairness / limitations",
    "",
    "- 本机 loopback、HTTP/1.1 keep-alive、无 TLS、无压缩；请求/响应都是极小 JSON，不包含数据库或外部 I/O。结果只测量框架在该配置下的运行时开销，不能外推为整体框架性能。",
    "- 所有框架使用同一个 oha 进程模型和同一台 16 逻辑 CPU 机器；没有 CPU pinning，oha 与服务器同机竞争 CPU，最快框架可能受负载生成器上限影响。",
    "- 响应均由各处理器手工构造相同的 JSON 字节和 `application/json`，因此比较的是路由、参数、请求体解析和中间件链路，而不是 JSON 序列化实现。",
    "- 中间件请求：native/sunx/dunx/Hono 都是 next 风格的三层包装；Elysia 2 的路由钩子不是 next 风格，等价实现是 3 个 route-local `afterHandle`（`beforeHandle` 留空），因此中间件成本的含义不同。",
    "- dunx 关闭了默认的 `requestLogging` 和 `bootLogging`（否则会包含日志/trace 开销），sunx 关闭请求超时计时器（`timeout: 0`）以匹配其他没有超时器的框架。Elysia 2 仍是 beta，不能代表 1.4 稳定版。",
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
