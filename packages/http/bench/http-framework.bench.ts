import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * 同机、同 Bun 版本的 HTTP 框架对比基准（支持非 AOT / JIT 与 Bun 1.5 AOT 原生单文件编译两种独立模式）。
 *
 * - 第三方框架只安装到系统临时目录，不写入仓库依赖。
 * - 每个框架启动独立进程，统一监听 127.0.0.1:0，使用同一个 oha 负载生成器。
 * - 先校验响应，再预热，按多个并发级别交错采样。
 *
 * 运行（JIT）：bun --cwd packages/http bench:http
 * 运行（AOT）：bun packages/http/bench/http-framework.bench.ts --aot
 * 快速校验：BENCH_QUICK=1 bun --cwd packages/http bench:http [--aot]
 */

const PINNED = {
  "@dunx/core": "3.10.8",
  "@dunx/http": "3.10.8",
  "@dunx/transform": "3.10.8",
  elysia: "2.0.0-rc.10",
  hono: "5.0.4",
  "@nestjs/core": "12.7.4",
  "@nestjs/common": "12.7.4",
  "@nestjs/platform-express": "12.7.4",
  "reflect-metadata": "0.2.2",
  rxjs: "7.8.2",
} as const;

const AOT_MODE = Bun.argv.includes("--aot") || Bun.env.BENCH_MODE === "aot";
const MODE: "jit" | "aot" = AOT_MODE ? "aot" : "jit";
const QUICK = Bun.env.BENCH_QUICK === "1";
const SAMPLES = Number(Bun.env.BENCH_SAMPLES ?? (QUICK ? 1 : 3));
const DURATION_SECONDS = Number(Bun.env.BENCH_DURATION ?? (QUICK ? 1 : 1.5));
const WARMUP_SECONDS = Number(Bun.env.BENCH_WARMUP ?? (QUICK ? 0.5 : 1));
const CONCURRENCY = (Bun.env.BENCH_CONCURRENCY ?? (QUICK ? "10" : "10,32,50,100"))
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);
// c=1000 每次 oha 占用 1000 个客户端临时端口；Windows 默认范围仅 16384。
// 通过减少高并发采样数并按批等待 TIME_WAIT 过期，避免 socket 缓冲区耗尽（10055）。
const HEAVY_CONCURRENCY_FLOOR = 1000;
const HEAVY_SAMPLES = Number(Bun.env.BENCH_HEAVY_SAMPLES ?? (QUICK ? 0 : 1));
const HEAVY_BATCH = Number(Bun.env.BENCH_HEAVY_BATCH ?? 10);
const HEAVY_COOLDOWN_MS = Number(Bun.env.BENCH_HEAVY_COOLDOWN_MS ?? 245_000);
const INITIAL_HEAVY_COOLDOWN = Bun.env.BENCH_INITIAL_COOLDOWN === "1";
const PIN_CPU =
  !Bun.argv.includes("--no-pin") &&
  Bun.env.BENCH_PIN_CPU !== "0" &&
  Bun.env.BENCH_PIN_CPU !== "false";

interface CpuPinningPlan {
  readonly enabled: boolean;
  readonly hybrid: boolean;
  readonly totalPhysicalCores: number;
  readonly activePhysicalCores: number;
  readonly serverMaskHex: string;
  readonly clientMaskHex: string;
  readonly serverLogicalCpus: readonly number[];
  readonly clientLogicalCpus: readonly number[];
  readonly priority: "high" | "normal";
  readonly ecoQosDisabled: boolean;
  readonly pinServer: (pid: number) => void;
  readonly pinClient: (pid: number) => void;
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
    totalPhysicalCores: 0,
    activePhysicalCores: 0,
    serverMaskHex: "0x0",
    clientMaskHex: "0x0",
    serverLogicalCpus: [],
    clientLogicalCpus: [],
    priority: "normal",
    ecoQosDisabled: false,
    pinServer: () => {},
    pinClient: () => {},
  };
  if (!PIN_CPU) return noopPlan;

  if (process.platform === "linux") {
    const taskset = Bun.which("taskset");
    if (!taskset) {
      console.warn(
        "[bench] WARNING: CPU pinning is enabled on Linux, but 'taskset' was not found on PATH. Running UNPINNED (install util-linux for core isolation).",
      );
      return noopPlan;
    }
    try {
      const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
      const coreMap = new Map<string, number[]>();
      let currentCpu: number | undefined;
      let currentPhys = "0";
      let currentCore: string | undefined;
      const flush = () => {
        if (currentCpu === undefined) return;
        const key = `${currentPhys}:${currentCore ?? currentCpu}`;
        const list = coreMap.get(key) ?? [];
        list.push(currentCpu);
        coreMap.set(key, list);
        currentCpu = undefined;
        currentCore = undefined;
      };
      for (const line of cpuinfo.split("\n")) {
        if (!line.trim()) {
          flush();
          continue;
        }
        const [rawKey, rawVal] = line.split(":");
        if (!rawKey || rawVal === undefined) continue;
        const key = rawKey.trim();
        const val = rawVal.trim();
        if (key === "processor") currentCpu = Number(val);
        else if (key === "physical id") currentPhys = val;
        else if (key === "core id") currentCore = val;
      }
      flush();
      const cores = [...coreMap.values()];
      if (cores.length < 2) return noopPlan;
      const serverCoreCount = Math.max(1, Math.floor(cores.length / 3));
      const serverLogicalCpus = cores.slice(0, serverCoreCount).flat();
      const clientLogicalCpus = cores.slice(serverCoreCount).flat();
      if (serverLogicalCpus.length === 0 || clientLogicalCpus.length === 0) return noopPlan;
      let serverMask = 0n;
      let clientMask = 0n;
      for (const cpu of serverLogicalCpus) serverMask |= 1n << BigInt(cpu);
      for (const cpu of clientLogicalCpus) clientMask |= 1n << BigInt(cpu);
      const serverList = serverLogicalCpus.join(",");
      const clientList = clientLogicalCpus.join(",");
      const pinWithTaskset = (pid: number, list: string) => {
        if (!Number.isInteger(pid) || pid <= 0) return;
        Bun.spawnSync([taskset, "-pc", list, String(pid)], {
          stdout: "ignore",
          stderr: "ignore",
        });
      };
      return {
        enabled: true,
        hybrid: false,
        totalPhysicalCores: cores.length,
        activePhysicalCores: cores.length,
        serverMaskHex: `0x${serverMask.toString(16).padStart(4, "0")}`,
        clientMaskHex: `0x${clientMask.toString(16).padStart(4, "0")}`,
        serverLogicalCpus,
        clientLogicalCpus,
        priority: "normal",
        ecoQosDisabled: false,
        pinServer: (pid: number) => pinWithTaskset(pid, serverList),
        pinClient: (pid: number) => pinWithTaskset(pid, clientList),
      };
    } catch {
      return noopPlan;
    }
  }

  if (process.platform !== "win32") return noopPlan;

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
    if (allCores.length < 2) return noopPlan;

    let maxEfficiency = 0;
    let minEfficiency = Number.POSITIVE_INFINITY;
    for (const core of allCores) {
      if (core.efficiencyClass > maxEfficiency) maxEfficiency = core.efficiencyClass;
      if (core.efficiencyClass < minEfficiency) minEfficiency = core.efficiencyClass;
    }
    const hybrid = maxEfficiency > minEfficiency;
    const fastCores = allCores.filter((core) => core.efficiencyClass === maxEfficiency);
    const selectedCores = fastCores.length >= 2 ? fastCores : allCores;
    const serverCoreCount = Math.max(1, Math.floor(selectedCores.length / 3));

    let serverMask = 0n;
    let clientMask = 0n;
    for (let i = 0; i < selectedCores.length; i++) {
      const mask = selectedCores[i]?.mask ?? 0n;
      if (i < serverCoreCount) serverMask |= mask;
      else clientMask |= mask;
    }
    if (serverMask === 0n || clientMask === 0n) return noopPlan;

    // PROCESS_SET_INFORMATION (0x0200) | PROCESS_QUERY_LIMITED_INFORMATION (0x1000)
    const PROCESS_ACCESS = 0x1200;
    // HIGH_PRIORITY_CLASS (0x00000080)
    const HIGH_PRIORITY = 0x80;
    // ProcessPowerThrottling = 4; Version = 1, ControlMask = 1 (EXECUTION_SPEED), StateMask = 0 (disable EcoQoS)
    const throttleBuf = new Uint32Array([1, 1, 0]);
    const throttlePtr = ptr(throttleBuf);
    const throttleLen = throttleBuf.byteLength;

    const applyPin = (pid: number, affinityMask: bigint) => {
      if (!Number.isInteger(pid) || pid <= 0) return;
      const handle = kernel32.symbols.OpenProcess(PROCESS_ACCESS, false, pid);
      if (!handle) return;
      try {
        kernel32.symbols.SetProcessInformation(handle, 4, throttlePtr, throttleLen);
        kernel32.symbols.SetPriorityClass(handle, HIGH_PRIORITY);
        kernel32.symbols.SetProcessAffinityMask(handle, affinityMask);
      } finally {
        kernel32.symbols.CloseHandle(handle);
      }
    };

    const serverMaskHex = `0x${serverMask.toString(16).padStart(4, "0")}`;
    const clientMaskHex = `0x${clientMask.toString(16).padStart(4, "0")}`;
    return {
      enabled: true,
      hybrid,
      totalPhysicalCores: allCores.length,
      activePhysicalCores: selectedCores.length,
      serverMaskHex,
      clientMaskHex,
      serverLogicalCpus: maskToCpuList(serverMask),
      clientLogicalCpus: maskToCpuList(clientMask),
      priority: "high",
      ecoQosDisabled: true,
      pinServer: (pid: number) => applyPin(pid, serverMask),
      pinClient: (pid: number) => applyPin(pid, clientMask),
    };
  } catch {
    return noopPlan;
  }
}

const cpuPinning = detectCpuPinningPlan();
if (cpuPinning.enabled) {
  const schedNote = cpuPinning.ecoQosDisabled
    ? "priority=HIGH, EcoQoS=off"
    : `priority=${cpuPinning.priority}, taskset`;
  console.log(
    `[CPU Pinning] ${cpuPinning.hybrid ? "Hybrid P-Core isolation" : "Physical core isolation"} active: ` +
      `server CPUs [${cpuPinning.serverLogicalCpus.join(",")}] (${cpuPinning.serverMaskHex}), ` +
      `oha CPUs [${cpuPinning.clientLogicalCpus.join(",")}] (${cpuPinning.clientMaskHex}), ${schedNote}`,
  );
}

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

// ~4 KiB 嵌套 JSON 载荷，用于测量较大 JSON 请求体反序列化 + 序列化回显开销。
const LARGE_POST_BODY = JSON.stringify({
  requestId: "req-bench-001",
  tenant: "acme-corp",
  meta: {
    region: "ap-east-1",
    version: 2,
    flags: { dryRun: false, trace: true, priority: "high" },
  },
  items: Array.from({ length: 27 }, (_, index) => ({
    id: index + 1,
    sku: `SKU-${1000 + index}`,
    title: `Benchmark Item #${index + 1}`,
    qty: (index % 5) + 1,
    price: Number((19.99 + index * 1.5).toFixed(2)),
    tags: ["fast", "json", `tier-${index % 3}`],
    attrs: { weight: 120 + index, fragile: index % 2 === 0 },
  })),
});

const WORKLOADS: readonly Workload[] = [
  { key: "hello", name: 'GET /hello ("hello")', method: "GET", path: "/hello" },
  { key: "json", name: "GET JSON", method: "GET", path: "/json" },
  { key: "params", name: "GET route params", method: "GET", path: "/users/123" },
  { key: "post-hello", name: 'POST /hello ("hello")', method: "POST", path: "/hello" },
  { key: "post-json", name: "POST JSON (no body)", method: "POST", path: "/json" },
  {
    key: "post-json-large",
    name: "POST /json/large (~4 KiB echo)",
    method: "POST",
    path: "/json/large",
    body: LARGE_POST_BODY,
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
  executablePath?: string;
  compileMs?: number;
  binaryMiB?: number;
}

const frameworks: Framework[] = [
  { key: "native", label: "Bun.serve", file: "native.ts", args: [], version: `Bun ${Bun.version}` },
  { key: "sunx", label: "@sunxjs/http", file: "sunx.ts", args: [], version: "workspace" },
  { key: "dunx", label: "@dunx/http", file: "dunx.ts", args: [], version: PINNED["@dunx/http"] },
  { key: "elysia", label: "ElysiaJS", file: "elysia.ts", args: [], version: PINNED.elysia },
  { key: "hono", label: "Hono", file: "hono.ts", args: [], version: PINNED.hono },
  { key: "hyper", label: "Hyper", file: "hyper.ts", args: [], version: "git" },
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

const coreUrl = pathToFileURL(join(repoRoot, "packages/core/dist/index.js")).href;
const httpUrl = pathToFileURL(join(repoRoot, "packages/http/dist/index.js")).href;
const sunxPreload = join(repoRoot, "packages/transform/dist/preload.js").replace(/\\/g, "/");

await Bun.write(join(serversDir, "native.ts"), nativeServer());
await Bun.write(join(serversDir, "sunx.ts"), sunxServer(coreUrl, httpUrl));
await Bun.write(join(serversDir, "dunx.ts"), dunxServer());
await Bun.write(join(serversDir, "elysia.ts"), elysiaServer());
await Bun.write(join(serversDir, "hono.ts"), honoServer());
const hyperDir = Bun.env.BENCH_HYPER_DIR
  ? resolve(Bun.env.BENCH_HYPER_DIR)
  : join(workDir, "vendor", "hyper");
if (!Bun.env.BENCH_HYPER_DIR) {
  console.log(`Cloning pontusab/hyper into ${hyperDir}`);
  await mkdir(join(workDir, "vendor"), { recursive: true });
  const clone = Bun.spawn(
    ["git", "clone", "--depth", "1", "https://github.com/pontusab/hyper.git", hyperDir],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(clone.stdout as ReadableStream<Uint8Array>).text(),
    new Response(clone.stderr as ReadableStream<Uint8Array>).text(),
    clone.exited,
  ]);
  if (code !== 0)
    throw new Error(`git clone pontusab/hyper failed (${code})\n${stdout}\n${stderr}`);
}
const hyperCorePkg = (await Bun.file(join(hyperDir, "packages/core/package.json")).json()) as {
  version: string;
};
let hyperSha = "";
if (Bun.which("git")) {
  const hyperShaProc = Bun.spawn(["git", "-C", hyperDir, "rev-parse", "--short", "HEAD"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  hyperSha = (await new Response(hyperShaProc.stdout as ReadableStream<Uint8Array>).text()).trim();
  await hyperShaProc.exited;
} else {
  try {
    const head = (await Bun.file(join(hyperDir, ".git/HEAD")).text()).trim();
    if (head.startsWith("ref:")) {
      const refPath = head.slice(4).trim();
      const refFile = Bun.file(join(hyperDir, ".git", refPath));
      if (await refFile.exists()) {
        hyperSha = (await refFile.text()).trim().slice(0, 7);
      } else {
        const packed = await Bun.file(join(hyperDir, ".git/packed-refs")).text();
        for (const line of packed.split("\n")) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const [sha, ref] = line.trim().split(/\s+/);
          if (ref === refPath && sha) {
            hyperSha = sha.slice(0, 7);
            break;
          }
        }
      }
    } else if (/^[0-9a-f]{7,}$/i.test(head)) {
      hyperSha = head.slice(0, 7);
    }
  } catch {
    hyperSha = "";
  }
}
const hyperFramework = frameworks.find((f) => f.key === "hyper");
if (hyperFramework) {
  hyperFramework.version = hyperSha ? `${hyperCorePkg.version}@${hyperSha}` : hyperCorePkg.version;
}
const hyperCoreUrl = pathToFileURL(join(hyperDir, "packages/core/src/index.ts")).href;
await Bun.write(join(serversDir, "hyper.ts"), hyperServer(hyperCoreUrl));
await Bun.write(join(serversDir, "nest.ts"), nestServer());
const nestTsconfigPath = join(workDir, "nest.tsconfig.json");
await Bun.write(
  nestTsconfigPath,
  JSON.stringify({
    compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true },
  }),
);

if (AOT_MODE) {
  const binDir = join(workDir, "bin");
  await mkdir(binDir, { recursive: true });
  const ext = process.platform === "win32" ? ".exe" : "";
  const { createTransformPlugin } = (await import(
    pathToFileURL(join(repoRoot, "packages/transform/dist/index.js")).href
  )) as { readonly createTransformPlugin: () => Bun.BunPlugin };
  const dunxTransformEntry = Bun.resolveSync("@dunx/transform", workDir);
  const dunxTransformMod = (await import(pathToFileURL(dunxTransformEntry).href)) as {
    readonly depsPlugin?: () => Bun.BunPlugin;
  };
  for (const framework of frameworks) {
    const outfile = join(binDir, `${framework.key}${ext}`);
    const plugins: Bun.BunPlugin[] =
      framework.key === "sunx"
        ? [createTransformPlugin()]
        : framework.key === "dunx" && typeof dunxTransformMod.depsPlugin === "function"
          ? [dunxTransformMod.depsPlugin()]
          : [];
    console.log(`[AOT] Compiling ${framework.label} (${framework.version}) -> ${outfile}`);
    const t0 = performance.now();
    const res = await Bun.build({
      entrypoints: [join(serversDir, framework.file)],
      target: "bun",
      ...(framework.key === "nest" ? { tsconfig: nestTsconfigPath } : {}),
      plugins,
      compile: {
        outfile,
        aot: true,
        trim: true,
      } as never,
    });
    const compileMs = performance.now() - t0;
    if (!res.success) {
      const details = res.logs.map((l) => l.message).join("\n");
      throw new Error(`AOT compilation failed for ${framework.label}:\n${details}`);
    }
    const sizeBytes = statSync(outfile).size;
    framework.executablePath = outfile;
    framework.compileMs = compileMs;
    framework.binaryMiB = sizeBytes / 1024 ** 2;
    console.log(
      `[AOT] Compiled ${framework.label} in ${compileMs.toFixed(0)}ms (${framework.binaryMiB.toFixed(1)} MiB)`,
    );
  }
} else {
  frameworks[1]!.args = ["--preload", sunxPreload];
  frameworks[2]!.args = ["--preload", "@dunx/transform/preload"];
}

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
  const cmd = framework.executablePath
    ? [framework.executablePath]
    : [process.execPath, ...framework.args, join(serversDir, framework.file)];
  const child = Bun.spawn({
    cmd,
    cwd: workDir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
  });
  cpuPinning.pinServer(child.pid);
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
  const expectations: Readonly<
    Record<string, { body: string; contentType: string; middleware?: boolean }>
  > = {
    hello: { body: "hello", contentType: "text/plain" },
    json: { body: JSON.stringify({ ok: true }), contentType: "application/json" },
    params: { body: JSON.stringify({ id: "123" }), contentType: "application/json" },
    "post-hello": { body: "hello", contentType: "text/plain" },
    "post-json": { body: JSON.stringify({ ok: true }), contentType: "application/json" },
    "post-json-large": { body: LARGE_POST_BODY, contentType: "application/json" },
    middleware: {
      body: JSON.stringify({ ok: true, mw: 3 }),
      contentType: "application/json",
      middleware: true,
    },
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
    if (!(response.headers.get("content-type") ?? "").includes(expected.contentType)) {
      throw new Error(
        `${server.framework.label} ${workload.name} did not return ${expected.contentType} (got ${response.headers.get("content-type")}).`,
      );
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
    args.push("-m", "POST");
    if (workload.body !== undefined) {
      args.push("-H", "content-type: application/json", "-d", workload.body);
    }
  }
  args.push(server.url + workload.path);

  const child = Bun.spawn({
    cmd: args,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  cpuPinning.pinClient(child.pid);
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
  if (
    (heavyRuns > 0 && heavyRuns % HEAVY_BATCH === 0) ||
    (heavyRuns === 0 && INITIAL_HEAVY_COOLDOWN)
  ) {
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
  mode: MODE,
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
    mode: MODE,
    samples: SAMPLES,
    durationSeconds: DURATION_SECONDS,
    warmupSeconds: WARMUP_SECONDS,
    concurrency: CONCURRENCY,
    heavySamples: HEAVY_SAMPLES,
    heavyBatch: HEAVY_BATCH,
    heavyCooldownMs: HEAVY_COOLDOWN_MS,
    host: "127.0.0.1:0",
    httpVersion: "HTTP/1.1 keep-alive",
    ...(cpuPinning.enabled
      ? {
          cpuPinning: {
            hybrid: cpuPinning.hybrid,
            serverMask: cpuPinning.serverMaskHex,
            clientMask: cpuPinning.clientMaskHex,
            serverLogicalCpus: cpuPinning.serverLogicalCpus,
            clientLogicalCpus: cpuPinning.clientLogicalCpus,
            priority: cpuPinning.priority,
            ecoQosDisabled: cpuPinning.ecoQosDisabled,
          },
        }
      : {}),
    ...(AOT_MODE ? { aot: true, trim: true } : {}),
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
  ...(AOT_MODE
    ? {
        aotArtifacts: frameworks.map((framework) => ({
          framework: framework.key,
          compileMs: framework.compileMs ?? 0,
          binaryMiB: framework.binaryMiB ?? 0,
        })),
      }
    : {}),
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
    CONCURRENCY.join(",") !== "10,32,50,100" ||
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
      "Publish a full, error-free benchmark with c=10/32/50/100 and at least 3 samples.",
    );
  }
  const snapshot = {
    ...meta,
    samples: undefined,
    frameworks: frameworks.map(({ key, label, version }) => ({ key, label, version })),
  };
  const targetDocFile = AOT_MODE
    ? "docs/components/http-benchmark-aot.json"
    : "docs/components/http-benchmark.json";
  await Bun.write(join(repoRoot, targetDocFile), JSON.stringify(snapshot, null, 2) + "\n");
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
    `# Sunx HTTP framework benchmark (${AOT_MODE ? "Bun 1.5 AOT Standalone Native Binary" : "Non-AOT / JIT Runtime"})`,
    "",
    `- 模式: ${AOT_MODE ? "AOT (`Bun.build({ compile: { aot: true, trim: true } })` 单文件原生二进制)" : "非 AOT（JIT，`bun run` 直接运行源码）"}`,
    `- 日期: ${meta.date}`,
    `- 机器: ${meta.platform} ${meta.release} ${meta.arch}, ${meta.logicalCpus} logical CPUs, ${(meta.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB`,
    `- CPU: ${meta.cpu}`,
    `- Bun: ${meta.bun}`,
    `- oha: ${meta.oha}`,
    `- 版本: ${Object.entries(meta.versions)
      .map(([name, version]) => `${name}=${version}`)
      .join(", ")}`,
    `- 配置: ${meta.config.samples} samples × ${meta.config.durationSeconds}s, warmup ${meta.config.warmupSeconds}s, concurrency ${meta.config.concurrency.join("/")}${meta.config.heavySamples === undefined ? "" : `（c≥1000 使用 ${meta.config.heavySamples} 个采样）`}, ${meta.config.host}, ${meta.config.httpVersion}`,
    ...(cpuPinning.enabled
      ? [
          `- CPU 绑核与调度控制: ${cpuPinning.hybrid ? "混合架构仅启用 P 核隔离" : "物理核隔离"}（Server CPUs=[${cpuPinning.serverLogicalCpus.join(",")}] ${cpuPinning.serverMaskHex}，oha CPUs=[${cpuPinning.clientLogicalCpus.join(",")}] ${cpuPinning.clientMaskHex}${cpuPinning.ecoQosDisabled ? "，Priority=HIGH，EcoQoS=Disabled" : "，taskset"}）`,
        ]
      : []),
    `- 启动到 READY（单次观测，不参与吞吐统计）: ${Object.entries(meta.startupMs)
      .map(([key, value]) => `${key}=${value === null ? "n/a" : `${value.toFixed(0)}ms`}`)
      .join(", ")}`,
    ...(AOT_MODE
      ? [
          `- AOT 编译耗时与单文件体积: ${frameworks
            .map(
              (f) =>
                `${f.key}=${(f.compileMs ?? 0).toFixed(0)}ms/${(f.binaryMiB ?? 0).toFixed(1)}MiB`,
            )
            .join(", ")}`,
        ]
      : []),
    "",
    "## Startup / shutdown / differences",
    "",
    "| Framework | Startup | Shutdown | DI | Middleware | Default logging |",
    "|---|---|---|---|---|---|",
    "| Bun.serve | `Bun.serve({ routes, fetch })` | `server.stop(false)` on SIGTERM | 无 | 手工组合 3 层包装 | 无 |",
    "| @sunxjs/http | `HttpFactory.create()` + `app.listen()` 构建原生路由表（Trie 惰性编译） | `app.close()` drain + stop | Core 模块/构造注入 | `HttpMiddleware`，Controller 级 3 层 | 评测关闭 `logRoutes` 与 `logger` |",
    "| @dunx/http | `HttpFactory.create()` 编译 DI/路由，`listen(0)` | `app.shutdown()` | @dunx/core DI | `Middleware`，模块级 3 层 | 评测关闭 requestLogging/bootLogging |",
    "| NestJS (Express) | `NestFactory.create()` + `app.listen(0)` | `app.close()` | Nest 模块/Controller DI | `MiddlewareConsumer.apply`，仅 /mw 三层 | `logger: false` |",
    "| ElysiaJS 2 RC | `new Elysia()` 链式注册，`listen({ port, hostname })` | `app.stop()` | 无容器（插件/装饰器） | 路由级 `afterHandle` ×3，非 next 风格 | 无 |",
    "| Hono | `new Hono()`，`Bun.serve({ fetch: app.fetch })` | `server.stop(false)` | 无 | `app.use` 3 层 next 中间件 | 无 |",
    "| Hyper | `new Hyper({ security: { headers: false, rejectMethodOverride: false } })` + `listen()` | `app.stop(false)` | 无容器（组件源码内联） | 路由级 `{ use: [...] }` 3 层 next 中间件 | 无 |",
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
    "- 同机仅启动一个被测服务，每轮轮换框架顺序。在 Windows 混合大小核 CPU 上默认开启 P 核隔离绑核（服务端与 oha 分别绑定互不重叠的物理 P 核簇、禁用后台 EcoQoS 节流并启用 High 优先级），消除 P/E 核随机迁移抖动；可通过 BENCH_PIN_CPU=0 关闭。c=100/1000 时单个 oha 进程可能先于服务端饱和，吞吐绝对值同时受回环网络栈与负载生成器上限约束。",
    "- 内存为操作系统 RSS，包含 Bun 运行时、框架与已加载依赖的常驻集；Ready 在启动与响应校验后读取，Peak 使用 OS 峰值计数器（Windows PeakWorkingSet64 / Linux VmHWM，macOS 取观测最大值）。GC 时机与分配器策略会影响结果，不能外推为堆内存或生产容量。",
    "- 校验所有响应的状态码、文本/JSON 字节、Content-Type 及 /mw 的三个响应头。Nest 使用默认 Express 适配器解析请求体并序列化 Controller 返回的对象；其他处理器手工构造 Response。结果包含相应适配器成本，不是单测路由器。",
    "- Nest 使用 Bun 运行（非 Node.js），仅 /mw 通过三个设置响应头后调用 next() 的 Express 中间件，关闭 Nest 日志。",
    "- 中间件请求：native/sunx/dunx/Hono 都是 next 风格的三层包装；Elysia 2 的路由钩子不是 next 风格，等价实现是 3 个 route-local `afterHandle`（`beforeHandle` 留空），因此中间件成本的含义不同。",
    "- dunx 关闭了默认的 `requestLogging` 和 `bootLogging`（否则会包含日志/trace 开销），sunx 关闭请求超时计时器（`timeout: 0`）以匹配其他没有超时器的框架。Elysia 使用固定的 RC 版本，不代表稳定版。",
    "- Sunx、dunx 启动时包含 DI/模块初始化；Elysia 也有插件注册；Hono 和原生 Bun.serve 没有 DI。请求阶段不解析 Scoped 服务，因此 DI 只影响启动，不影响这些请求吞吐。",
    "- 请求日志默认值不同：dunx 默认开启 request logging（本评测关闭），sunx 评测关闭 `logRoutes` 与 `logger`（与 dunx / Nest 一致），Hono/Elysia/Hyper/原生没有默认请求日志。",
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
    "/hello": { GET: () => new Response("hello"), POST: () => new Response("hello") },
    "/json": { GET: () => json({ ok: true }), POST: () => json({ ok: true }) },
    "/users/:id": { GET: (request) => json({ id: (request as Request & { params: { id: string } }).params.id }) },
    "/json/large": { POST: async (request) => {
      const body = await request.json();
      return json(body);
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
  return `import { defineModule } from ${JSON.stringify(coreUrl)};
import {
  Controller,
  Get,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from ${JSON.stringify(httpUrl)};

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

@Controller("/")
class BenchController {
  @Get("/hello")
  hello() { return new Response("hello"); }

  @Post("/hello")
  postHello() { return new Response("hello"); }

  @Get("/json")
  json() { return json({ ok: true }); }

  @Post("/json")
  postJson() { return json({ ok: true }); }

  @Get("/users/:id")
  user(ctx: HttpContext<{ id: string }>) { return json({ id: ctx.params.id }); }

  @Post("/json/large")
  async jsonLarge(ctx: HttpContext) {
    const body = await ctx.request.json();
    return json(body);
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
  logRoutes: false,
});
const app = await HttpFactory.create({ name: "Root", imports: [feature, http] }, { logger: false });
const server = await app.listen();
console.log("READY " + server.url);

process.on("SIGTERM", async () => {
  await server.close();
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
  @Get("/hello")
  hello() { return new Response("hello"); }

  @Post("/hello")
  postHello() { return new Response("hello"); }

  @Get("/json")
  json() { return json({ ok: true }); }

  @Post("/json")
  postJson() { return json({ ok: true }); }

  @Get("/users/:id")
  user(input: Input) {
    const params = input.req.params as { id: string };
    return json({ id: params.id });
  }

  @Post("/json/large")
  async jsonLarge(input: Input) {
    const body = await input.req.json();
    return json(body);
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

const app = new Elysia()
  .get("/hello", () => new Response("hello"))
  .post("/hello", () => new Response("hello"))
  .get("/json", () => json({ ok: true }))
  .post("/json", () => json({ ok: true }))
  .get("/users/:id", ({ params }) => json({ id: params.id }))
  .post("/json/large", async ({ request }) => {
    const body = await request.json();
    return json(body);
  })
  .get(
    "/mw",
    {
      afterHandle: [
        ({ set }) => { set.headers["x-mw-1"] = "1"; },
        ({ set }) => { set.headers["x-mw-2"] = "1"; },
        ({ set }) => { set.headers["x-mw-3"] = "1"; },
      ],
    },
    () => json({ ok: true, mw: 3 }),
  );

app.listen({ port: 0, hostname: "127.0.0.1" });
console.log("READY " + app.server!.url.href);

process.on("SIGTERM", () => { app.stop(); process.exit(0); });
`;
}

function nestServer(): string {
  return `import "reflect-metadata";
import { Body, Controller, Get, Header, HttpCode, Module, Param, Post, RequestMethod } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

@Controller()
class BenchController {
  @Get("hello") @Header("content-type", "text/plain; charset=utf-8") hello() { return "hello"; }
  @Post("hello") @HttpCode(200) @Header("content-type", "text/plain; charset=utf-8") postHello() { return "hello"; }
  @Get("json") json() { return { ok: true }; }
  @Post("json") @HttpCode(200) postJson() { return { ok: true }; }
  @Get("users/:id") user(@Param("id") id: string) { return { id }; }
  @Post("json/large") @HttpCode(200) jsonLarge(@Body() body: unknown) { return body; }
  @Get("mw") mw() { return { ok: true, mw: 3 }; }
}

@Module({ controllers: [BenchController] })
class AppModule {
  configure(consumer: any) {
    const layers = [1, 2, 3].map((i) => (_req: any, res: any, next: any) => {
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

app.get("/hello", () => new Response("hello"));
app.post("/hello", () => new Response("hello"));
app.get("/json", () => json({ ok: true }));
app.post("/json", () => json({ ok: true }));
app.get("/users/:id", (context) => json({ id: context.req.param("id") }));
app.post("/json/large", async (context) => {
  const body = await context.req.json();
  return json(body);
});
app.get("/mw", () => json({ ok: true, mw: 3 }));

const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
console.log("READY " + server.url.href);
process.on("SIGTERM", async () => { await server.stop(false); process.exit(0); });
`;
}

function hyperServer(hyperCoreUrl: string): string {
  return `import { Hyper, type Middleware } from ${JSON.stringify(hyperCoreUrl)};

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

const mw = (index: number): Middleware => async ({ next }) => {
  const response = await next();
  if (response instanceof Response) {
    response.headers.set("x-mw-" + index, "1");
  }
  return response;
};

const app = new Hyper({ security: { headers: false, rejectMethodOverride: false } })
  .get("/hello", () => new Response("hello"))
  .post("/hello", () => new Response("hello"))
  .get("/json", () => json({ ok: true }))
  .post("/json", () => json({ ok: true }))
  .get("/users/:id", ({ params }) => json({ id: params.id }))
  .post("/json/large", ({ body }) => json(body))
  .get("/mw", { use: [mw(1), mw(2), mw(3)] }, () => json({ ok: true, mw: 3 }));

app.listen({ port: 0, hostname: "127.0.0.1", development: false, banner: false });
console.log("READY " + app.server!.url.href);

process.on("SIGTERM", async () => {
  await app.stop(false);
  process.exit(0);
});
`;
}
