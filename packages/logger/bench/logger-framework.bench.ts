import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * 同机、跨运行时（Bun / Node.js）的日志框架对比基准。
 *
 * - 第三方框架仅安装到系统临时目录，不写入仓库依赖。
 * - 每个 (runtime, framework) 在独立子进程中运行，预热并校验输出格式/脱敏/文件行数后再采样。
 * - 覆盖吞吐、批量微窗口延迟（p50/p95/p99）、堆分配（heap bytes/op）、RSS 内存（Ready/Peak）及真实异步文件落盘。
 *
 * 运行（默认 both）：bun run bench:logger
 * 仅 Bun / Node：bun packages/logger/bench/logger-framework.bench.ts --runtime bun|node|both
 * 快速冒烟：BENCH_QUICK=1 bun run bench:logger
 */

const PINNED = {
  pino: "10.4.0",
  winston: "3.19.0",
  bunyan: "1.8.15",
  tslog: "5.5.1",
  log4js: "6.9.1",
} as const;

type RuntimeKind = "bun" | "node";

const QUICK = Bun.env.BENCH_QUICK === "1";
const ROUNDS = Number(Bun.env.BENCH_ROUNDS ?? (QUICK ? 2 : 5));
const ITER_SCALE = Number(Bun.env.BENCH_ITER_SCALE ?? 1);
const PIN_CPU =
  !Bun.argv.includes("--no-pin") &&
  Bun.env.BENCH_PIN_CPU !== "0" &&
  Bun.env.BENCH_PIN_CPU !== "false";

function parseRuntimeArg(): RuntimeKind[] {
  const idx = Bun.argv.indexOf("--runtime");
  const raw = (idx >= 0 ? Bun.argv[idx + 1] : Bun.env.BENCH_RUNTIME) ?? "both";
  const nodeBin = Bun.which("node");
  if (raw === "bun") return ["bun"];
  if (raw === "node") {
    if (!nodeBin) throw new Error("node is required when --runtime node is specified.");
    return ["node"];
  }
  if (raw === "both") {
    return nodeBin ? ["bun", "node"] : ["bun"];
  }
  throw new Error(`Invalid --runtime "${raw}"; expected bun, node, or both.`);
}

const RUNTIMES = parseRuntimeArg();

interface CpuPinningPlan {
  readonly enabled: boolean;
  readonly hybrid: boolean;
  readonly workerMaskHex: string;
  readonly workerLogicalCpus: readonly number[];
  readonly priority: "high" | "normal";
  readonly ecoQosDisabled: boolean;
  readonly pinWorker: (pid: number) => void;
}

function maskToCpuList(mask: bigint): number[] {
  const list: number[] = [];
  for (let bit = 0; bit < 64; bit++) {
    if ((mask & (1n << BigInt(bit))) !== 0n) list.push(bit);
  }
  return list;
}

function detectCpuPinningPlan(): CpuPinningPlan {
  const noopPlan: CpuPinningPlan = {
    enabled: false,
    hybrid: false,
    workerMaskHex: "0x0",
    workerLogicalCpus: [],
    priority: "normal",
    ecoQosDisabled: false,
    pinWorker: () => {},
  };
  if (!PIN_CPU || process.platform !== "win32") return noopPlan;

  try {
    const kernel32 = dlopen("kernel32.dll", {
      GetLogicalProcessorInformationEx: {
        args: [FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.bool,
      },
      OpenProcess: {
        args: [FFIType.u32, FFIType.bool, FFIType.u32],
        returns: FFIType.ptr,
      },
      SetProcessAffinityMask: {
        args: [FFIType.ptr, FFIType.u64],
        returns: FFIType.bool,
      },
      SetPriorityClass: {
        args: [FFIType.ptr, FFIType.u32],
        returns: FFIType.bool,
      },
      SetProcessInformation: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32],
        returns: FFIType.bool,
      },
      CloseHandle: {
        args: [FFIType.ptr],
        returns: FFIType.bool,
      },
    });

    const lenBuf = new Uint32Array(1);
    kernel32.symbols.GetLogicalProcessorInformationEx(0, null, ptr(lenBuf));
    const byteLen = lenBuf[0] ?? 0;
    if (byteLen <= 0) return noopPlan;

    const raw = new Uint8Array(byteLen);
    const view = new DataView(raw.buffer);
    if (!kernel32.symbols.GetLogicalProcessorInformationEx(0, ptr(raw), ptr(lenBuf))) {
      return noopPlan;
    }

    const allCores: { efficiencyClass: number; mask: bigint }[] = [];
    let offset = 0;
    while (offset + 8 <= byteLen) {
      const relation = view.getUint32(offset, true);
      const size = view.getUint32(offset + 4, true);
      if (size <= 0 || offset + size > byteLen) break;
      if (relation === 0 && size >= 48) {
        const efficiencyClass = view.getUint8(offset + 9);
        const group = view.getUint16(offset + 40, true);
        const mask = view.getBigUint64(offset + 32, true);
        if (group === 0 && mask !== 0n) {
          allCores.push({ efficiencyClass, mask });
        }
      }
      offset += size;
    }
    if (allCores.length < 1) return noopPlan;

    let maxEfficiency = 0;
    let minEfficiency = Number.POSITIVE_INFINITY;
    for (const core of allCores) {
      if (core.efficiencyClass > maxEfficiency) maxEfficiency = core.efficiencyClass;
      if (core.efficiencyClass < minEfficiency) minEfficiency = core.efficiencyClass;
    }
    const hybrid = maxEfficiency > minEfficiency;
    const fastCores = allCores.filter((core) => core.efficiencyClass === maxEfficiency);
    const selectedCores = fastCores.length >= 2 ? fastCores : allCores;
    const workerCoreCount = Math.max(1, Math.min(2, selectedCores.length));

    let workerMask = 0n;
    for (let i = 0; i < workerCoreCount; i++) {
      workerMask |= selectedCores[i]?.mask ?? 0n;
    }
    if (workerMask === 0n) return noopPlan;

    const PROCESS_ACCESS = 0x1200;
    const HIGH_PRIORITY = 0x80;
    const throttleBuf = new Uint32Array([1, 1, 0]);
    const throttlePtr = ptr(throttleBuf);
    const throttleLen = throttleBuf.byteLength;

    const applyPin = (pid: number) => {
      if (!Number.isInteger(pid) || pid <= 0) return;
      const handle = kernel32.symbols.OpenProcess(PROCESS_ACCESS, false, pid);
      if (!handle) return;
      try {
        kernel32.symbols.SetProcessInformation(handle, 4, throttlePtr, throttleLen);
        kernel32.symbols.SetPriorityClass(handle, HIGH_PRIORITY);
        kernel32.symbols.SetProcessAffinityMask(handle, workerMask);
      } finally {
        kernel32.symbols.CloseHandle(handle);
      }
    };

    return {
      enabled: true,
      hybrid,
      workerMaskHex: `0x${workerMask.toString(16).padStart(4, "0")}`,
      workerLogicalCpus: maskToCpuList(workerMask),
      priority: "high",
      ecoQosDisabled: true,
      pinWorker: applyPin,
    };
  } catch {
    return noopPlan;
  }
}

const cpuPinning = detectCpuPinningPlan();
if (cpuPinning.enabled) {
  console.log(
    `[CPU Pinning] ${cpuPinning.hybrid ? "Hybrid P-Core isolation" : "Physical core isolation"} active: ` +
      `worker CPUs [${cpuPinning.workerLogicalCpus.join(",")}] (${cpuPinning.workerMaskHex}), priority=HIGH, EcoQoS=off`,
  );
}

interface WorkloadDef {
  readonly key: string;
  readonly label: string;
  readonly iters: number;
  readonly warmup: number;
  readonly windows: number;
  readonly windowOps: number;
  readonly heapBurst: number;
}

const BASE_ITERS = Number(Bun.env.BENCH_ITERS ?? 0);
const scale = (n: number) => Math.max(100, Math.round(n * ITER_SCALE));

const WORKLOADS: readonly WorkloadDef[] = [
  {
    key: "disabled",
    label: "debug (disabled gate)",
    iters: BASE_ITERS > 0 ? BASE_ITERS * 4 : scale(QUICK ? 50_000 : 200_000),
    warmup: scale(QUICK ? 5_000 : 20_000),
    windows: QUICK ? 100 : 500,
    windowOps: 64,
    heapBurst: QUICK ? 5_000 : 20_000,
  },
  {
    key: "basic",
    label: "info (no ctx)",
    iters: BASE_ITERS > 0 ? BASE_ITERS : scale(QUICK ? 10_000 : 50_000),
    warmup: scale(QUICK ? 2_000 : 5_000),
    windows: QUICK ? 100 : 500,
    windowOps: 64,
    heapBurst: QUICK ? 2_000 : 10_000,
  },
  {
    key: "flat",
    label: "info (flat 3 keys)",
    iters: BASE_ITERS > 0 ? BASE_ITERS : scale(QUICK ? 10_000 : 50_000),
    warmup: scale(QUICK ? 2_000 : 5_000),
    windows: QUICK ? 100 : 500,
    windowOps: 64,
    heapBurst: QUICK ? 2_000 : 10_000,
  },
  {
    key: "child",
    label: "child.info (static + 3 keys)",
    iters: BASE_ITERS > 0 ? BASE_ITERS : scale(QUICK ? 10_000 : 50_000),
    warmup: scale(QUICK ? 2_000 : 5_000),
    windows: QUICK ? 100 : 500,
    windowOps: 64,
    heapBurst: QUICK ? 2_000 : 10_000,
  },
  {
    key: "nested",
    label: "info (nested + redact)",
    iters: BASE_ITERS > 0 ? BASE_ITERS : scale(QUICK ? 10_000 : 50_000),
    warmup: scale(QUICK ? 2_000 : 5_000),
    windows: QUICK ? 100 : 500,
    windowOps: 64,
    heapBurst: QUICK ? 2_000 : 10_000,
  },
  {
    key: "error",
    label: "error (Error + 1 key)",
    iters:
      BASE_ITERS > 0 ? Math.max(1000, Math.round(BASE_ITERS * 0.4)) : scale(QUICK ? 5_000 : 20_000),
    warmup: scale(QUICK ? 1_000 : 2_000),
    windows: QUICK ? 80 : 300,
    windowOps: 32,
    heapBurst: QUICK ? 1_000 : 5_000,
  },
  {
    key: "file",
    label: "async file write + flush",
    iters: scale(QUICK ? 5_000 : 20_000),
    warmup: 0,
    windows: 0,
    windowOps: 0,
    heapBurst: 0,
  },
];

interface FrameworkDef {
  readonly key: string;
  readonly label: string;
  readonly version: string;
  readonly note: string;
}

const FRAMEWORKS: FrameworkDef[] = [
  {
    key: "sunx",
    label: "@sunxjs/logger",
    version: "workspace",
    note: "默认生产配置（mask: true, ALS: true, StreamTransport / FileTransport）",
  },
  {
    key: "sunx-raw",
    label: "@sunxjs/logger (raw)",
    version: "workspace",
    note: "对齐 Pino/Bunyan 默认（mask: false, ALS: false）",
  },
  {
    key: "sunx-template",
    label: "@sunxjs/logger (template)",
    version: "workspace",
    note: "默认生产配置（mask: true, ALS: true）+ logger.template() 预编译模板",
  },
  {
    key: "pino",
    label: "pino",
    version: PINNED.pino,
    note: "null destination / pino.destination({ sync: false, minLength: 4096 })；nested 开启 redact: ['password']",
  },
  {
    key: "winston",
    label: "winston",
    version: PINNED.winston,
    note: "format.combine(timestamp, json) + transports.Stream (file/null)",
  },
  {
    key: "bunyan",
    label: "bunyan",
    version: PINNED.bunyan,
    note: "raw JSON stream / file path stream",
  },
  {
    key: "tslog",
    label: "tslog",
    version: PINNED.tslog,
    note: "type: 'hidden' + attachTransport({ format: 'json' }) / fileTransport",
  },
  {
    key: "log4js",
    label: "log4js",
    version: PINNED.log4js,
    note: "custom JSON null appender / type: 'file' appender",
  },
];

interface WorkerWorkloadResult {
  readonly workload: string;
  readonly opsPerSec: number;
  readonly medianNs: number;
  readonly p50Ns: number | null;
  readonly p95Ns: number | null;
  readonly p99Ns: number | null;
  readonly heapBytesPerOp: number | null;
  readonly flushTotalMs: number | null;
  readonly verified: string;
}

interface WorkerPayload {
  readonly runtime: RuntimeKind;
  readonly runtimeVersion: string;
  readonly framework: string;
  readonly readyRssBytes: number;
  readonly peakRssBytes: number;
  readonly workloads: readonly WorkerWorkloadResult[];
}

interface SummaryRow extends WorkerWorkloadResult {
  readonly runtime: RuntimeKind;
  readonly framework: string;
  vsPino?: number;
}

interface MemoryRow {
  readonly runtime: RuntimeKind;
  readonly framework: string;
  readonly readyMiB: number;
  readonly peakMiB: number;
}

async function readOsMemory(
  pid: number,
): Promise<{ rssBytes: number; peakBytes: number } | undefined> {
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
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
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
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const rss = Number(stdout.trim()) * 1024;
    if (code !== 0 || !Number.isFinite(rss)) return undefined;
    return { rssBytes: rss, peakBytes: rss };
  } catch {
    return undefined;
  }
}

async function capture(cmd: readonly string[]): Promise<string> {
  const child = Bun.spawn({
    cmd: [...cmd],
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`Command failed (${code}): ${cmd.join(" ")}\n${stderr}`);
  return (stdout || stderr).trim();
}

const repoRoot = resolve(import.meta.dir, "../../..");
const loggerSrcUrl = pathToFileURL(join(repoRoot, "packages/logger/index.ts")).href;
const loggerDistPath = join(repoRoot, "packages/logger/dist/index.js");
const loggerDistUrl = pathToFileURL(loggerDistPath).href;

if (RUNTIMES.includes("node") && !existsSync(loggerDistPath)) {
  throw new Error(
    `Missing built @sunxjs/logger dist entry (${loggerDistPath}). Run "bun run build" first.`,
  );
}

const workDir = join(
  tmpdir(),
  `sunx-logger-bench-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(workDir, { recursive: true });

await Bun.write(
  join(workDir, "package.json"),
  JSON.stringify(
    {
      name: "sunx-logger-bench",
      private: true,
      type: "module",
      dependencies: PINNED,
    },
    null,
    2,
  ) + "\n",
);

console.log(`Installing pinned third-party loggers in ${workDir}`);
{
  const install = Bun.spawn(["bun", "install", "--exact"], {
    cwd: workDir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(install.stdout).text(),
    new Response(install.stderr).text(),
    install.exited,
  ]);
  if (code !== 0) throw new Error(`bun install failed (${code})\n${stdout}\n${stderr}`);
}

async function installedVersion(name: keyof typeof PINNED): Promise<string> {
  const pkgJson = (await Bun.file(join(workDir, "node_modules", name, "package.json")).json()) as {
    version: string;
  };
  return pkgJson.version;
}

for (const fw of FRAMEWORKS) {
  if (fw.key in PINNED) {
    (fw as { version: string }).version = await installedVersion(fw.key as keyof typeof PINNED);
  }
}

const workerPath = join(workDir, "worker.mjs");
await Bun.write(workerPath, buildWorkerScript());

const runtimeVersions: Record<string, string> = {};
if (RUNTIMES.includes("bun")) runtimeVersions.bun = Bun.version;
if (RUNTIMES.includes("node"))
  runtimeVersions.node = (await capture(["node", "--version"])).replace(/^v/, "");

const results: SummaryRow[] = [];
const memoryRows: MemoryRow[] = [];

for (const runtime of RUNTIMES) {
  console.log(
    `\n=== Runtime: ${runtime} ${runtimeVersions[runtime]} (${ROUNDS} rounds${QUICK ? ", QUICK" : ""}) ===`,
  );
  const nodeBin = runtime === "node" ? (Bun.which("node") ?? "node") : process.execPath;

  for (const fw of FRAMEWORKS) {
    const filePath = join(workDir, `out-${runtime}-${fw.key}.log`);
    const cmd =
      runtime === "bun" ? [process.execPath, workerPath] : [nodeBin, "--expose-gc", workerPath];

    const child = Bun.spawn({
      cmd,
      cwd: workDir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        NO_COLOR: "1",
        NODE_ENV: "production",
        BENCH_RUNTIME: runtime,
        BENCH_FRAMEWORK: fw.key,
        BENCH_ROUNDS: String(ROUNDS),
        BENCH_FILE_PATH: filePath,
        BENCH_WORKLOADS: JSON.stringify(WORKLOADS),
        BENCH_SUNX_URL: runtime === "bun" ? loggerSrcUrl : loggerDistUrl,
      },
    });
    cpuPinning.pinWorker(child.pid);

    let peakObserved = 0;
    const sampleTimer = setInterval(async () => {
      const m = await readOsMemory(child.pid);
      if (m && m.peakBytes > peakObserved) peakObserved = m.peakBytes;
    }, 150);

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearInterval(sampleTimer);
    await rm(filePath, { force: true }).catch(() => {});

    if (code !== 0) {
      throw new Error(
        `Worker failed [${runtime}/${fw.key}] (exit ${code})\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
      );
    }

    const markerLine = stdout
      .split(/\r?\n/)
      .reverse()
      .find((line) => line.startsWith("__BENCH_RESULT__"));
    if (!markerLine) {
      throw new Error(
        `Worker [${runtime}/${fw.key}] produced no result marker.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
      );
    }

    const payload = JSON.parse(markerLine.slice("__BENCH_RESULT__".length)) as WorkerPayload;
    const peakBytes = Math.max(payload.peakRssBytes, peakObserved);
    memoryRows.push({
      runtime,
      framework: fw.key,
      readyMiB: payload.readyRssBytes / 1024 ** 2,
      peakMiB: peakBytes / 1024 ** 2,
    });

    for (const w of payload.workloads) {
      results.push({ ...w, runtime, framework: fw.key });
    }

    const summaryStr = payload.workloads
      .map((w) => `${w.workload}=${Math.round(w.opsPerSec / 1000)}k/s`)
      .join(" ");
    console.log(
      `  ✓ ${fw.label.padEnd(22)} ready=${(payload.readyRssBytes / 1024 ** 2).toFixed(1)}MiB peak=${(peakBytes / 1024 ** 2).toFixed(1)}MiB | ${summaryStr}`,
    );
  }
}

// Compute vsPino ratios per (runtime, workload)
for (const row of results) {
  const pino = results.find(
    (c) => c.runtime === row.runtime && c.workload === row.workload && c.framework === "pino",
  );
  if (pino && pino.opsPerSec > 0) {
    row.vsPino = row.opsPerSec / pino.opsPerSec;
  }
}

const meta = {
  date: new Date().toISOString(),
  platform: platform(),
  release: release(),
  arch: arch(),
  cpu: cpus()[0]?.model ?? "unknown",
  logicalCpus: cpus().length,
  totalMemoryBytes: totalmem(),
  runtimes: runtimeVersions,
  config: {
    quick: QUICK,
    rounds: ROUNDS,
    iterScale: ITER_SCALE,
    cpuPinning: cpuPinning.enabled
      ? {
          hybrid: cpuPinning.hybrid,
          workerMask: cpuPinning.workerMaskHex,
          workerLogicalCpus: cpuPinning.workerLogicalCpus,
          priority: cpuPinning.priority,
          ecoQosDisabled: cpuPinning.ecoQosDisabled,
        }
      : undefined,
  },
  frameworks: FRAMEWORKS,
  workloads: WORKLOADS,
  memory: memoryRows,
  summary: results,
};

const markdown = renderMarkdown(meta);
await Bun.write(join(workDir, "results.json"), JSON.stringify(meta, null, 2) + "\n");
await Bun.write(join(workDir, "results.md"), markdown + "\n");
console.log(`\n${markdown}`);
console.log(`\nArtifacts: ${join(workDir, "results.json")}`);
console.log(`           ${join(workDir, "results.md")}`);

function renderMarkdown(data: typeof meta): string {
  const numFmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const dec = (v: number | null, d = 1) => (v === null ? "n/a" : v.toFixed(d));
  const fwLabel = (key: string) => {
    const f = data.frameworks.find((x) => x.key === key);
    return f ? `${f.label} ${f.version}` : key;
  };

  const lines: string[] = [
    "# Logger Framework Benchmark (Bun & Node.js)",
    "",
    `- 日期: ${data.date}`,
    `- 机器: ${data.platform} ${data.release} ${data.arch}, ${data.logicalCpus} logical CPUs, ${(data.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB`,
    `- CPU: ${data.cpu}`,
    `- 运行时: ${Object.entries(data.runtimes)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ")}`,
    `- 配置: ${data.config.rounds} rounds${data.config.quick ? " (QUICK)" : ""}, iterScale=${data.config.iterScale}`,
    ...(data.config.cpuPinning
      ? [
          `- CPU 绑核: ${data.config.cpuPinning.hybrid ? "P-Core" : "Physical"} CPUs [${data.config.cpuPinning.workerLogicalCpus.join(",")}] (${data.config.cpuPinning.workerMask}), Priority=HIGH, EcoQoS=off`,
        ]
      : []),
    "",
    "## Frameworks",
    "",
    "| Framework | Version | Configuration |",
    "|---|---|---|",
    ...data.frameworks.map((f) => `| ${f.label} | ${f.version} | ${f.note} |`),
  ];

  for (const runtime of RUNTIMES) {
    lines.push("", `## Results — ${runtime} ${data.runtimes[runtime]}`);

    for (const w of data.workloads) {
      lines.push(
        "",
        `### ${w.label} (${numFmt.format(w.iters)} ops/round)`,
        "",
        w.key === "file"
          ? "| Framework | ops/s (median) | vs pino | total ms | ns/op |"
          : "| Framework | ops/s (median) | vs pino | median ns | p50 ns | p95 ns | p99 ns | heap B/op |",
        w.key === "file" ? "|---|---:|---:|---:|---:|" : "|---|---:|---:|---:|---:|---:|---:|---:|",
      );

      const rows = data.summary
        .filter((r) => r.runtime === runtime && r.workload === w.key)
        .sort((a, b) => b.opsPerSec - a.opsPerSec);

      for (const r of rows) {
        const ratio = r.vsPino === undefined ? "n/a" : `${(r.vsPino * 100).toFixed(0)}%`;
        if (w.key === "file") {
          lines.push(
            `| ${fwLabel(r.framework)} | ${numFmt.format(r.opsPerSec)} | ${ratio} | ${dec(r.flushTotalMs, 2)} | ${dec(r.medianNs, 1)} |`,
          );
        } else {
          lines.push(
            `| ${fwLabel(r.framework)} | ${numFmt.format(r.opsPerSec)} | ${ratio} | ${dec(r.medianNs, 1)} | ${dec(r.p50Ns, 1)} | ${dec(r.p95Ns, 1)} | ${dec(r.p99Ns, 1)} | ${dec(r.heapBytesPerOp, 0)} |`,
          );
        }
      }
    }

    lines.push(
      "",
      `### Memory (RSS) — ${runtime} ${data.runtimes[runtime]}`,
      "",
      "| Framework | Ready MiB | Peak MiB |",
      "|---|---:|---:|",
    );
    const mems = data.memory
      .filter((m) => m.runtime === runtime)
      .sort((a, b) => a.peakMiB - b.peakMiB);
    for (const m of mems) {
      lines.push(
        `| ${fwLabel(m.framework)} | ${m.readyMiB.toFixed(1)} | ${m.peakMiB.toFixed(1)} |`,
      );
    }
  }

  lines.push(
    "",
    "## Fairness / Methodology",
    "",
    "- 第三方日志库安装于临时目录，每个 `(runtime, framework)` 使用独立子进程隔离 GC 与 JIT 缓存。",
    "- 流基准均输出真实完整 NDJSON 行至零开销 null sink（避免终端 I/O 与磁盘噪声影响序列化/管线测量）。",
    "- `sunx` 保留默认生产安全能力（敏感字段脱敏 + AsyncLocalStorage 上下文）；`sunx-raw` 关闭 `mask` 与 `useAsyncContext`，用于与不默认开启脱敏/ALS 的 `pino`/`bunyan`/`winston` 做等价对比。",
    "- `nested` 负载下 `sunx` 与 `pino`（显式配置 `redact: ['password']`）均验证 `password` 已被替换为脱敏占位符。",
    "- `file` 负载执行真实异步缓冲文件写入与 `flush/close`，并校验落盘总行数精确等于迭代次数。",
    "- 延迟百分位（p50/p95/p99）按 `windowOps` 批处理微窗口采样 `process.hrtime.bigint()`，消除单次计时器分辨率量化失真。",
  );

  return lines.join("\n");
}

function buildWorkerScript(): string {
  return `import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { Writable } from "node:stream";

const RUNTIME = process.env.BENCH_RUNTIME;
const FRAMEWORK = process.env.BENCH_FRAMEWORK;
const ROUNDS = Number(process.env.BENCH_ROUNDS || "5");
const FILE_PATH = process.env.BENCH_FILE_PATH;
const WORKLOADS = JSON.parse(process.env.BENCH_WORKLOADS);
const SUNX_URL = process.env.BENCH_SUNX_URL;

function runGc() {
  if (RUNTIME === "bun" && typeof globalThis.Bun?.gc === "function") {
    globalThis.Bun.gc(true);
  } else if (typeof globalThis.gc === "function") {
    globalThis.gc();
  }
}

function nowNs() {
  return process.hrtime.bigint();
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

class NullSink {
  constructor() {
    this.last = "";
    this.count = 0;
  }
  write(chunk) {
    this.last = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.count++;
    return true;
  }
  reset() {
    this.last = "";
    this.count = 0;
  }
}

class NullNodeWritable extends Writable {
  constructor(sink) {
    super({ decodeStrings: false });
    this.sink = sink;
  }
  _write(chunk, _enc, cb) {
    this.sink.write(chunk);
    cb();
  }
}

async function waitStreamFinish(stream) {
  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    stream.once("error", onErr);
    stream.once("finish", () => {
      stream.removeListener("error", onErr);
      resolve();
    });
    stream.end();
  });
}

async function createStreamHarness(mode) {
  const sink = new NullSink();

  if (FRAMEWORK === "sunx-template") {
    const mod = await import(SUNX_URL);
    const logger = mod.createStructuredLogger({
      level: "info",
      mask: true,
      useAsyncContext: true,
      format: mod.jsonFormat(),
      transports: [new mod.StreamTransport({ stream: sink })],
    });
    const child = logger.child({ service: "orders", env: "prod" });
    const tplDebug = logger.template("debug", ["a"]);
    const tplBasic = logger.template("info", []);
    const tplFlat = logger.template("info", [
      ["orderId", "string"],
      ["amount", "number"],
      ["ok", "boolean"],
    ]);
    const tplChild = child.template("info", [
      ["orderId", "string"],
      ["amount", "number"],
      ["ok", "boolean"],
    ]);
    const tplNested = logger.template("info", [
      ["password", "string"],
      ["meta", "unknown"],
    ]);
    const tplError = logger.template("error", ["error", ["requestId", "string"]]);
    return {
      sink,
      debug: (msg, ctx) => tplDebug(msg, ctx.a),
      infoNoCtx: (msg) => tplBasic(msg),
      infoObj: (msg, obj) =>
        mode === "nested"
          ? tplNested(msg, obj.password, obj.meta)
          : tplFlat(msg, obj.orderId, obj.amount, obj.ok),
      childObj: (msg, obj) => tplChild(msg, obj.orderId, obj.amount, obj.ok),
      errorObj: (msg, err, ctx) => tplError(msg, err, ctx.requestId),
      close: () => logger.close(),
      expectRedacted: true,
    };
  }

  if (FRAMEWORK === "sunx" || FRAMEWORK === "sunx-raw") {
    const mod = await import(SUNX_URL);
    const isRaw = FRAMEWORK === "sunx-raw";
    const logger = mod.createStructuredLogger({
      level: "info",
      mask: !isRaw,
      useAsyncContext: !isRaw,
      format: mod.jsonFormat(),
      transports: [new mod.StreamTransport({ stream: sink })],
    });
    const child = logger.child({ service: "orders", env: "prod" });
    return {
      sink,
      debug: (msg, ctx) => logger.debug(msg, ctx),
      infoNoCtx: (msg) => logger.info(msg),
      infoObj: (msg, obj) => logger.info(msg, obj),
      childObj: (msg, obj) => child.info(msg, obj),
      errorObj: (msg, err, ctx) => logger.error(msg, err, ctx),
      close: () => logger.close(),
      expectRedacted: !isRaw,
    };
  }

  if (FRAMEWORK === "pino") {
    const { default: pino } = await import("pino");
    const opts = mode === "nested"
      ? { level: "info", redact: ["password"] }
      : { level: "info" };
    const logger = pino(opts, sink);
    const child = logger.child({ service: "orders", env: "prod" });
    return {
      sink,
      debug: (msg, ctx) => logger.debug(ctx, msg),
      infoNoCtx: (msg) => logger.info(msg),
      infoObj: (msg, obj) => logger.info(obj, msg),
      childObj: (msg, obj) => child.info(obj, msg),
      errorObj: (msg, err, ctx) => logger.error({ err, ...ctx }, msg),
      close: async () => {},
      expectRedacted: mode === "nested",
    };
  }

  if (FRAMEWORK === "winston") {
    const { default: winston } = await import("winston");
    const writable = new NullNodeWritable(sink);
    const logger = winston.createLogger({
      level: "info",
      format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
      transports: [new winston.transports.Stream({ stream: writable })],
    });
    const child = logger.child({ service: "orders", env: "prod" });
    return {
      sink,
      debug: (msg, ctx) => logger.debug(msg, ctx),
      infoNoCtx: (msg) => logger.info(msg),
      infoObj: (msg, obj) => logger.info(msg, obj),
      childObj: (msg, obj) => child.info(msg, obj),
      errorObj: (msg, err, ctx) => logger.error(msg, { err: { name: err.name, message: err.message, stack: err.stack }, ...ctx }),
      close: async () => { logger.close(); },
      expectRedacted: false,
    };
  }

  if (FRAMEWORK === "bunyan") {
    const { default: bunyan } = await import("bunyan");
    const writable = new NullNodeWritable(sink);
    const logger = bunyan.createLogger({
      name: "bench",
      level: "info",
      streams: [{ level: "info", stream: writable }],
    });
    const child = logger.child({ service: "orders", env: "prod" });
    return {
      sink,
      debug: (msg, ctx) => logger.debug(ctx, msg),
      infoNoCtx: (msg) => logger.info(msg),
      infoObj: (msg, obj) => logger.info(obj, msg),
      childObj: (msg, obj) => child.info(obj, msg),
      errorObj: (msg, err, ctx) => logger.error({ err, ...ctx }, msg),
      close: async () => {},
      expectRedacted: false,
    };
  }

  if (FRAMEWORK === "tslog") {
    const { Logger } = await import("tslog");
    const logger = new Logger({
      name: "bench",
      type: "hidden",
      minLevel: 3,
      stack: { capture: "off" },
    });
    logger.attachTransport({
      format: "json",
      write: (logObj) => {
        sink.write(typeof logObj === "string" ? logObj : JSON.stringify(logObj) + "\\n");
      },
    });
    const child = logger.getSubLogger({ name: "orders" }, { service: "orders", env: "prod" });
    return {
      sink,
      debug: (msg, ctx) => logger.debug(msg, ctx),
      infoNoCtx: (msg) => logger.info(msg),
      infoObj: (msg, obj) => logger.info(msg, obj),
      childObj: (msg, obj) => child.info(msg, obj),
      errorObj: (msg, err, ctx) => logger.error(msg, err, ctx),
      close: async () => { await logger.flush(); },
      expectRedacted: false,
    };
  }

  if (FRAMEWORK === "log4js") {
    const log4jsMod = await import("log4js");
    const log4js = log4jsMod.default ?? log4jsMod;
    const customAppender = {
      configure: () => (loggingEvent) => {
        const line = JSON.stringify({
          timestamp: loggingEvent.startTime.toISOString(),
          level: loggingEvent.level.levelStr.toLowerCase(),
          category: loggingEvent.categoryName,
          data: loggingEvent.data,
        }) + "\\n";
        sink.write(line);
      },
    };
    log4js.configure({
      appenders: {
        nullsink: { type: customAppender },
      },
      categories: {
        default: { appenders: ["nullsink"], level: "info" },
      },
    });
    const logger = log4js.getLogger("bench");
    const child = log4js.getLogger("orders");
    child.addContext("service", "orders");
    child.addContext("env", "prod");
    return {
      sink,
      debug: (msg, ctx) => logger.debug(msg, ctx),
      infoNoCtx: (msg) => logger.info(msg),
      infoObj: (msg, obj) => logger.info(msg, obj),
      childObj: (msg, obj) => child.info(msg, obj),
      errorObj: (msg, err, ctx) => logger.error(msg, { name: err.name, message: err.message, stack: err.stack }, ctx),
      close: () => new Promise((res, rej) => log4js.shutdown((e) => (e ? rej(e) : res()))),
      expectRedacted: false,
    };
  }

  throw new Error("Unknown framework: " + FRAMEWORK);
}

async function runFileWorkload(iters) {
  await rm(FILE_PATH, { force: true }).catch(() => {});
  const t0 = nowNs();

  if (FRAMEWORK === "sunx-template") {
    const mod = await import(SUNX_URL);
    const logger = mod.createStructuredLogger({
      level: "info",
      mask: true,
      useAsyncContext: true,
      format: mod.jsonFormat(),
      transports: [
        new mod.FileTransport({
          path: FILE_PATH,
          format: mod.jsonFormat(),
          highWaterMark: 65536,
          flushIntervalMs: 0,
        }),
      ],
    });
    const tplFile = logger.template("info", "order paid", [
      ["orderId", "string"],
      ["amount", "number"],
      ["ok", "boolean"],
    ]);
    for (let i = 0; i < iters; i++) {
      tplFile("ord_123", 99, true);
    }
    await logger.close();
  } else if (FRAMEWORK === "sunx" || FRAMEWORK === "sunx-raw") {
    const mod = await import(SUNX_URL);
    const isRaw = FRAMEWORK === "sunx-raw";
    const logger = mod.createStructuredLogger({
      level: "info",
      mask: !isRaw,
      useAsyncContext: !isRaw,
      format: mod.jsonFormat(),
      transports: [
        new mod.FileTransport({
          path: FILE_PATH,
          format: mod.jsonFormat(),
          highWaterMark: 65536,
          flushIntervalMs: 0,
        }),
      ],
    });
    for (let i = 0; i < iters; i++) {
      logger.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
    }
    await logger.close();
  } else if (FRAMEWORK === "pino") {
    const { default: pino } = await import("pino");
    const dest = pino.destination({ dest: FILE_PATH, sync: false, minLength: 4096 });
    await once(dest, "ready");
    const logger = pino({ level: "info" }, dest);
    for (let i = 0; i < iters; i++) {
      logger.info({ orderId: "ord_123", amount: 99, ok: true }, "order paid");
    }
    dest.flushSync();
    dest.end();
    await once(dest, "close");
  } else if (FRAMEWORK === "winston") {
    const { default: winston } = await import("winston");
    const ws = createWriteStream(FILE_PATH, { highWaterMark: 65536 });
    const logger = winston.createLogger({
      level: "info",
      format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
      transports: [new winston.transports.Stream({ stream: ws })],
    });
    for (let i = 0; i < iters; i++) {
      logger.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
    }
    await waitStreamFinish(ws);
    logger.close();
  } else if (FRAMEWORK === "bunyan") {
    const { default: bunyan } = await import("bunyan");
    const ws = createWriteStream(FILE_PATH, { highWaterMark: 65536 });
    const logger = bunyan.createLogger({
      name: "bench",
      level: "info",
      streams: [{ level: "info", stream: ws }],
    });
    for (let i = 0; i < iters; i++) {
      logger.info({ orderId: "ord_123", amount: 99, ok: true }, "order paid");
    }
    await waitStreamFinish(ws);
  } else if (FRAMEWORK === "tslog") {
    const { Logger } = await import("tslog");
    const { fileTransport } = await import("tslog/transports/file");
    const logger = new Logger({
      name: "bench",
      type: "hidden",
      minLevel: 3,
      stack: { capture: "off" },
    });
    const transport = fileTransport({ path: FILE_PATH, format: "json" });
    logger.attachTransport(transport);
    for (let i = 0; i < iters; i++) {
      logger.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
    }
    await logger.flush();
    if (typeof transport[Symbol.asyncDispose] === "function") {
      await transport[Symbol.asyncDispose]();
    }
  } else if (FRAMEWORK === "log4js") {
    const log4jsMod = await import("log4js");
    const log4js = log4jsMod.default ?? log4jsMod;
    log4js.configure({
      appenders: {
        out: { type: "file", filename: FILE_PATH, layout: { type: "basic" } },
      },
      categories: {
        default: { appenders: ["out"], level: "info" },
      },
    });
    const logger = log4js.getLogger("bench");
    for (let i = 0; i < iters; i++) {
      logger.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
    }
    await new Promise((res, rej) => log4js.shutdown((e) => (e ? rej(e) : res())));
  }

  const totalNs = Number(nowNs() - t0);
  const content = await readFile(FILE_PATH, "utf8");
  const lines = content.split(/\\r?\\n/).filter((l) => l.length > 0).length;
  if (lines !== iters) {
    throw new Error(\`File line count mismatch for \${FRAMEWORK}: expected \${iters}, got \${lines}\`);
  }
  await rm(FILE_PATH, { force: true }).catch(() => {});

  const totalMs = totalNs / 1e6;
  const medianNs = totalNs / iters;
  return {
    workload: "file",
    opsPerSec: 1e9 / medianNs,
    medianNs,
    p50Ns: null,
    p95Ns: null,
    p99Ns: null,
    heapBytesPerOp: null,
    flushTotalMs: totalMs,
    verified: \`lines=\${lines}\`,
  };
}

async function main() {
  const defaultHarness = await createStreamHarness("default");
  const nestedHarness =
    FRAMEWORK === "pino" || FRAMEWORK === "sunx-template"
      ? await createStreamHarness("nested")
      : defaultHarness;

  // Validate output before timing
  defaultHarness.sink.reset();
  defaultHarness.infoObj("validate", { orderId: "ord_1", ok: true });
  const sampleLine = defaultHarness.sink.last.trim();
  if (!sampleLine) throw new Error(\`\${FRAMEWORK}: empty log output\`);
  JSON.parse(sampleLine);

  nestedHarness.sink.reset();
  nestedHarness.infoObj("auth check", { password: "super-secret-value", meta: { userId: "u_1", retries: 2 } });
  const nestedLine = nestedHarness.sink.last.trim();
  JSON.parse(nestedLine);
  if (nestedHarness.expectRedacted && nestedLine.includes("super-secret-value")) {
    throw new Error(\`\${FRAMEWORK}: expected password to be redacted in nested workload\`);
  }

  runGc();
  const readyRssBytes = process.memoryUsage().rss;

  const debugCtx = { a: 1 };
  const flatCtx = { orderId: "ord_123", amount: 99, ok: true };
  const nestedCtx = { password: "secret", meta: { userId: "u_1", retries: 2 } };
  const errObj = new Error("upstream timeout");
  const errCtx = { requestId: "req_1" };

  const out = [];
  for (const w of WORKLOADS) {
    if (w.key === "file") {
      // One warmup run? Skip for file to keep total time brisk, measure median across rounds
      const roundTotalMs = [];
      let lastRes = null;
      const fileRounds = Math.max(1, Math.min(ROUNDS, 3));
      for (let r = 0; r < fileRounds; r++) {
        lastRes = await runFileWorkload(w.iters);
        roundTotalMs.push(lastRes.flushTotalMs);
      }
      const medMs = median(roundTotalMs);
      const medNs = (medMs * 1e6) / w.iters;
      out.push({
        workload: "file",
        opsPerSec: 1e9 / medNs,
        medianNs: medNs,
        p50Ns: null,
        p95Ns: null,
        p99Ns: null,
        heapBytesPerOp: null,
        flushTotalMs: medMs,
        verified: lastRes.verified,
      });
      continue;
    }

    const h = w.key === "nested" ? nestedHarness : defaultHarness;
    const invoke =
      w.key === "disabled" ? () => h.debug("ignored", debugCtx)
      : w.key === "basic" ? () => h.infoNoCtx("hello world")
      : w.key === "flat" ? () => h.infoObj("order paid", flatCtx)
      : w.key === "child" ? () => h.childObj("order paid", flatCtx)
      : w.key === "nested" ? () => h.infoObj("auth check", nestedCtx)
      : () => h.errorObj("request failed", errObj, errCtx);

    // Warmup
    h.sink.reset();
    for (let i = 0; i < w.warmup; i++) invoke();
    if (w.key !== "disabled" && h.sink.count === 0) {
      throw new Error(\`\${FRAMEWORK}: workload \${w.key} produced 0 outputs\`);
    }

    // Throughput rounds
    const nsPerOpSamples = [];
    for (let r = 0; r < ROUNDS; r++) {
      const t0 = nowNs();
      for (let i = 0; i < w.iters; i++) invoke();
      const dt = Number(nowNs() - t0);
      nsPerOpSamples.push(dt / w.iters);
    }

    // Batched latency percentiles
    const winNsPerOp = [];
    for (let k = 0; k < w.windows; k++) {
      const t0 = nowNs();
      for (let j = 0; j < w.windowOps; j++) invoke();
      const dt = Number(nowNs() - t0);
      winNsPerOp.push(dt / w.windowOps);
    }
    winNsPerOp.sort((a, b) => a - b);

    // Heap allocation per op (requires --expose-gc on Node, Bun.gc on Bun)
    runGc();
    const h0 = process.memoryUsage().heapUsed;
    for (let i = 0; i < w.heapBurst; i++) invoke();
    const h1 = process.memoryUsage().heapUsed;
    const heapBytesPerOp = Math.max(0, (h1 - h0) / w.heapBurst);

    const medNs = median(nsPerOpSamples);
    out.push({
      workload: w.key,
      opsPerSec: 1e9 / medNs,
      medianNs: medNs,
      p50Ns: quantile(winNsPerOp, 0.5),
      p95Ns: quantile(winNsPerOp, 0.95),
      p99Ns: quantile(winNsPerOp, 0.99),
      heapBytesPerOp,
      flushTotalMs: null,
      verified: w.key === "disabled" ? "gated" : "json",
    });
  }

  await defaultHarness.close();
  if (nestedHarness !== defaultHarness) await nestedHarness.close();
  const peakRssBytes = process.memoryUsage().rss;

  const payload = {
    runtime: RUNTIME,
    runtimeVersion: RUNTIME === "bun" ? Bun.version : process.versions.node,
    framework: FRAMEWORK,
    readyRssBytes,
    peakRssBytes,
    workloads: out,
  };
  console.log("__BENCH_RESULT__" + JSON.stringify(payload));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
}
