import { useId, useState } from "react";
import jitSnapshot from "./http-benchmark.json";
import aotSnapshot from "./http-benchmark-aot.json";
import "./benchmark-chart.css";

const workloads = [
  ["hello", "GET /hello"],
  ["json", "GET /json"],
  ["params", "GET /users/:id"],
  ["post-hello", "POST /hello"],
  ["post-json", "POST /json"],
  ["post-json-large", "POST /json/large"],
  ["middleware", "GET /mw"],
] as const;

const colors: Record<string, string> = {
  native: "#64748b",
  sunx: "#ff7a00",
  dunx: "#3b82f6",
  elysia: "#8b5cf6",
  hono: "#10b981",
  hyper: "#06b6d4",
  nest: "#e0234e",
};

const formats = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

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
  readonly relativeToNative: number;
}

interface MemoryRow {
  readonly framework: string;
  readonly readyMiB: number;
  readonly peakMiB: number;
  readonly samples: number;
}

interface AotArtifactRow {
  readonly framework: string;
  readonly compileMs: number;
  readonly binaryMiB: number;
}

interface FrameworkEntry {
  readonly key: string;
  readonly label: string;
  readonly version: string;
}

interface CpuPinningConfig {
  readonly hybrid: boolean;
  readonly serverMask: string;
  readonly clientMask: string;
  readonly serverLogicalCpus: readonly number[];
  readonly clientLogicalCpus: readonly number[];
  readonly priority: string;
  readonly ecoQosDisabled: boolean;
}

interface BenchmarkSnapshot {
  readonly mode?: string;
  readonly date: string;
  readonly bun: string;
  readonly oha: string;
  readonly platform: string;
  readonly release: string;
  readonly arch: string;
  readonly cpu: string;
  readonly logicalCpus: number;
  readonly totalMemoryBytes: number;
  readonly disk?: string;
  readonly config: {
    readonly mode?: string;
    readonly samples: number;
    readonly durationSeconds: number;
    readonly warmupSeconds: number;
    readonly concurrency: readonly number[];
    readonly heavySamples?: number;
    readonly httpVersion: string;
    readonly cpuPinning?: CpuPinningConfig;
    readonly aot?: boolean;
    readonly trim?: boolean;
  };
  readonly startupMs?: Readonly<Record<string, number | null>>;
  readonly aotArtifacts?: readonly AotArtifactRow[];
  readonly memory?: readonly MemoryRow[];
  readonly summary: readonly SummaryRow[];
  readonly frameworks: readonly FrameworkEntry[];
}

type Metric = "rps" | "ratio" | "p99";
type WorkloadKey = (typeof workloads)[number][0];
export type BenchmarkMode = "jit" | "aot";

const fixed = (value: number | null | undefined, digits = 3) =>
  value == null ? "n/a" : value.toFixed(digits);

function metricValue(row: SummaryRow, metric: Metric) {
  if (metric === "ratio") return row.relativeToNative * 100;
  if (metric === "p99") return row.p99 ?? 0;
  return row.rps;
}

function metricText(row: SummaryRow, metric: Metric) {
  if (metric === "ratio") return `${(row.relativeToNative * 100).toFixed(1)}%`;
  if (metric === "rps") return formats.format(row.rps);
  return `${fixed(row.p99)} ms`;
}

export function BenchmarkChart({
  lang = "zh",
  mode = "jit",
}: {
  lang?: "zh" | "en";
  mode?: BenchmarkMode;
}) {
  const zh = lang === "zh";
  const snapshot: BenchmarkSnapshot =
    mode === "aot" ? (aotSnapshot as BenchmarkSnapshot) : (jitSnapshot as BenchmarkSnapshot);
  const uid = useId();
  const idPrefix = `${uid}-${mode}`;

  const names = new Map(
    snapshot.frameworks.map(({ key, label, version }) => [key, `${label} ${version}`]),
  );
  const shortLabels = new Map(snapshot.frameworks.map(({ key, label }) => [key, label]));
  const versions = new Map(snapshot.frameworks.map(({ key, version }) => [key, version]));
  const memoryRows = (snapshot.memory ?? []).slice();
  const memoryByFramework = new Map(memoryRows.map((row) => [row.framework, row]));
  const aotArtifacts = (snapshot.aotArtifacts ?? []).slice();

  const levels = snapshot.config.concurrency;
  const [concurrency, setConcurrency] = useState<number>(
    levels.includes(50) ? 50 : (levels[0] ?? 10),
  );
  const [workload, setWorkload] = useState<WorkloadKey>("json");
  const [metric, setMetric] = useState<Metric>("ratio");
  const metrics: Record<Metric, string> = {
    ratio: zh ? "相对原生 (%)" : "vs native (%)",
    rps: "req/s",
    p99: "p99 (ms)",
  };

  const tabId = (c: number) => `${idPrefix}-tab-${c}`;
  const panelId = (c: number) => `${idPrefix}-panel-${c}`;
  const workloadSelectId = `${idPrefix}-workload-select`;
  const concurrencyLabelId = `${idPrefix}-concurrency-label`;
  const metricLabelId = `${idPrefix}-metric-label`;
  const artifactsCaptionId = `${idPrefix}-artifacts-caption`;

  const heavySamples = snapshot.config.heavySamples;
  const samplesFor = (c: number) =>
    c >= 1000 ? (heavySamples ?? snapshot.config.samples) : snapshot.config.samples;

  const selectTab = (index: number) => {
    const next = levels[(index + levels.length) % levels.length];
    if (next === undefined) return;
    setConcurrency(next);
    const el = document.getElementById(tabId(next));
    el?.focus();
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const modeBadge =
    mode === "aot"
      ? zh
        ? "AOT 单文件原生二进制"
        : "AOT Native Binary"
      : zh
        ? "非 AOT（JIT 运行时）"
        : "Non-AOT (JIT Runtime)";

  return (
    <>
      <div className="bench-controls">
        <div className="bench-controls__header">
          <span className="bench-controls__mode-badge">{modeBadge}</span>
        </div>
        <ul className="bench-meta-list">
          <li>
            <span className="bench-meta-list__label">{zh ? "系统" : "OS"}</span>
            <span className="bench-meta-list__value">
              {snapshot.platform} {snapshot.release} {snapshot.arch}
            </span>
          </li>
          <li>
            <span className="bench-meta-list__label">CPU</span>
            <span className="bench-meta-list__value">
              {snapshot.cpu}（{snapshot.logicalCpus} {zh ? "线程" : "threads"}）
            </span>
          </li>
          {snapshot.disk && (
            <li>
              <span className="bench-meta-list__label">{zh ? "硬盘" : "Disk"}</span>
              <span className="bench-meta-list__value">{snapshot.disk}</span>
            </li>
          )}
          <li>
            <span className="bench-meta-list__label">{zh ? "内存" : "Memory"}</span>
            <span className="bench-meta-list__value">
              {(snapshot.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB
            </span>
          </li>
          <li>
            <span className="bench-meta-list__label">{zh ? "Bun 版本" : "Bun"}</span>
            <span className="bench-meta-list__value">{snapshot.bun}</span>
          </li>
          <li>
            <span className="bench-meta-list__label">{zh ? "测试工具" : "Tool"}</span>
            <span className="bench-meta-list__value">{snapshot.oha}</span>
          </li>
          <li className="bench-meta-list__wide">
            <span className="bench-meta-list__label">
              {mode === "aot"
                ? zh
                  ? "编译与运行参数"
                  : "Compile & run"
                : zh
                  ? "运行参数"
                  : "Run params"}
            </span>
            <span className="bench-meta-list__value">
              {mode === "aot"
                ? zh
                  ? "Bun.build({ compile: { aot: true, trim: true } }) · "
                  : "Bun.build({ compile: { aot: true, trim: true } }) · "
                : zh
                  ? "bun run 直接执行 TypeScript 源码 · "
                  : "bun run direct TypeScript source execution · "}
              {zh ? "每轮预热" : "Warmup"} {snapshot.config.warmupSeconds}s ·{" "}
              {snapshot.config.samples} × {snapshot.config.durationSeconds}s
              {heavySamples === undefined || !levels.some((c) => c >= 1000)
                ? ""
                : zh
                  ? `（并发 ≥1000 取 ${heavySamples} 次）`
                  : ` (c ≥ 1000: ${heavySamples} samples)`}{" "}
              · {snapshot.config.httpVersion}
              {snapshot.config.cpuPinning
                ? zh
                  ? ` · ${snapshot.config.cpuPinning.hybrid ? "P 核隔离绑核" : "物理核隔离绑核"}（Server CPUs ${snapshot.config.cpuPinning.serverLogicalCpus.join(",")} / oha CPUs ${snapshot.config.cpuPinning.clientLogicalCpus.join(",")}）`
                  : ` · ${snapshot.config.cpuPinning.hybrid ? "P-core isolated" : "Core-isolated"} (Server CPUs ${snapshot.config.cpuPinning.serverLogicalCpus.join(",")} / oha CPUs ${snapshot.config.cpuPinning.clientLogicalCpus.join(",")})`
                : ""}
            </span>
          </li>
        </ul>
        <div className="bench-controls__row">
          <label className="bench-controls__label" htmlFor={workloadSelectId}>
            {zh ? "测试项" : "Workload"}
          </label>
          <select
            id={workloadSelectId}
            className="bench-select"
            value={workload}
            onChange={(event) => setWorkload(event.target.value as WorkloadKey)}
          >
            {workloads.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
                {key === "hello" || key === "post-hello"
                  ? zh
                    ? '（返回 "hello"）'
                    : ' (returns "hello")'
                  : key === "post-json"
                    ? zh
                      ? "（返回 JSON）"
                      : " (JSON response)"
                    : key === "post-json-large"
                      ? zh
                        ? "（~4 KiB JSON 回显）"
                        : " (~4 KiB JSON echo)"
                      : key === "middleware"
                        ? zh
                          ? "（三层中间件）"
                          : " (3 middleware)"
                        : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="bench-controls__row">
          <span className="bench-controls__label" id={concurrencyLabelId}>
            {zh ? "并发数" : "Concurrency"}
          </span>
          <div role="tablist" className="bench-segmented" aria-labelledby={concurrencyLabelId}>
            {levels.map((c) => (
              <button
                type="button"
                role="tab"
                key={c}
                id={tabId(c)}
                className="bench-segmented__item"
                aria-selected={concurrency === c}
                tabIndex={concurrency === c ? 0 : -1}
                onClick={(event) => {
                  setConcurrency(c);
                  event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
                onKeyDown={(event) => {
                  const index = levels.indexOf(c);
                  if (event.key === "ArrowRight") selectTab(index + 1);
                  else if (event.key === "ArrowLeft") selectTab(index - 1);
                  else if (event.key === "Home") selectTab(0);
                  else if (event.key === "End") selectTab(levels.length - 1);
                }}
              >
                {zh ? `并发 ${c}` : `c = ${c}`}
              </button>
            ))}
          </div>
        </div>
        <div className="bench-controls__row">
          <span className="bench-controls__label" id={metricLabelId}>
            {zh ? "图表指标" : "Chart metric"}
          </span>
          <div role="group" className="bench-segmented" aria-labelledby={metricLabelId}>
            {(Object.keys(metrics) as Metric[]).map((m) => (
              <button
                type="button"
                key={m}
                className="bench-segmented__item"
                aria-pressed={metric === m}
                onClick={() => setMetric(m)}
              >
                {metrics[m]}
              </button>
            ))}
          </div>
        </div>
      </div>
      {levels.map((c) => (
        <div
          key={c}
          role="tabpanel"
          id={panelId(c)}
          aria-labelledby={tabId(c)}
          hidden={concurrency !== c}
        >
          {workloads
            .filter(([key]) => key === workload)
            .map(([key, label]) => {
              const rows = snapshot.summary
                .filter((r) => r.workload === key && r.concurrency === c)
                .slice()
                .sort((a, b) =>
                  metric === "p99"
                    ? (a.p99 ?? Number.POSITIVE_INFINITY) - (b.p99 ?? Number.POSITIVE_INFINITY) ||
                      b.rps - a.rps
                    : b.rps - a.rps,
                );
              const max = Math.max(...rows.map((r) => metricValue(r, metric)), 1);
              const title = `${label}${key === "middleware" ? (zh ? "（三层中间件）" : " (3 middleware)") : ""} · c = ${c}`;
              const captionId = `${idPrefix}-${key}-${c}-caption`;
              return (
                <section key={key}>
                  <h3>{title}</h3>
                  <figure className="bench-figure">
                    <figcaption>
                      {zh
                        ? `柱高按「${metrics[metric]}」等比缩放${
                            metric === "ratio"
                              ? "，虚线 100% 为同模式下原生 Bun.serve"
                              : metric === "p99"
                                ? "，按延迟从低到高排序（越低越好）"
                                : "，按吞吐量从高到低排序"
                          }`
                        : `Column height scales by "${metrics[metric]}"${
                            metric === "ratio"
                              ? "; dashed 100% line is native Bun.serve in the same mode"
                              : metric === "p99"
                                ? ", sorted low to high (lower is better)"
                                : ", sorted high to low"
                          }`}
                    </figcaption>
                    <div className="bench-chart-scroll">
                      <div className="bench-chart">
                        <div className="bench-chart__plot">
                          {metric === "ratio" && max >= 100 && (
                            <div
                              className="bench-chart__refline"
                              style={{ bottom: `${(100 / max) * 100}%` }}
                              aria-hidden="true"
                            >
                              <span className="bench-chart__reflabel">100% · Bun.serve</span>
                            </div>
                          )}
                          {rows.map((r) => {
                            const heightPct = Math.max(2, (metricValue(r, metric) / max) * 100);
                            const isSunx = r.framework === "sunx";
                            return (
                              <div
                                key={r.framework}
                                className={`bench-chart__col${isSunx ? " bench-chart__col--sunx" : ""}`}
                              >
                                <div
                                  className="bench-chart__meta-top"
                                  style={{ bottom: `calc(${heightPct}% + 6px)` }}
                                >
                                  <span className="bench-chart__value">
                                    {metricText(r, metric)}
                                  </span>
                                  {metric !== "ratio" && (
                                    <span className="bench-chart__subvalue">
                                      {(r.relativeToNative * 100).toFixed(1)}%
                                    </span>
                                  )}
                                </div>
                                <div
                                  className="bench-chart__bar"
                                  style={{
                                    height: `${heightPct}%`,
                                    background: colors[r.framework],
                                  }}
                                  aria-hidden="true"
                                />
                              </div>
                            );
                          })}
                        </div>
                        <ol className="bench-chart__labels" role="list">
                          {rows.map((r) => (
                            <li
                              key={r.framework}
                              className={`bench-chart__label${r.framework === "sunx" ? " bench-chart__label--sunx" : ""}`}
                            >
                              {shortLabels.get(r.framework)}
                              <span className="bench-chart__version">
                                {versions.get(r.framework)}
                              </span>
                            </li>
                          ))}
                        </ol>
                      </div>
                    </div>
                  </figure>
                  <div
                    className="bench-table-scroll"
                    tabIndex={0}
                    role="region"
                    aria-labelledby={captionId}
                  >
                    <table className="bench-table">
                      <caption id={captionId}>
                        {modeBadge} · {zh ? "各框架中位数" : "Medians by framework"} ·{" "}
                        {samplesFor(c)} × {snapshot.config.durationSeconds}s · {title}
                        {memoryRows.length > 0 &&
                          (zh
                            ? " · 启动耗时、启动后与峰值 RSS 为每框架独立进程指标，与工作负载无关"
                            : " · Startup, ready RSS, and peak RSS are per-framework process metrics, independent of workload")}
                      </caption>
                      <thead>
                        <tr>
                          {[
                            zh ? "框架 / 版本" : "Framework / version",
                            "req/s",
                            metrics.ratio,
                            "p50 ms",
                            "p95 ms",
                            "p99 ms",
                            zh ? "启动后 RSS (MiB)" : "Ready RSS (MiB)",
                            zh ? "峰值 RSS (MiB)" : "Peak RSS (MiB)",
                            zh ? "首次启动 (ms)" : "Startup (ms)",
                            zh ? "错误率" : "Errors",
                          ].map((heading) => (
                            <th key={heading} scope="col">
                              {heading}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => {
                          const m = memoryByFramework.get(r.framework);
                          const bootMs = snapshot.startupMs?.[r.framework];
                          return (
                            <tr key={r.framework}>
                              <th scope="row">{names.get(r.framework)}</th>
                              <td>{formats.format(r.rps)}</td>
                              <td>{(r.relativeToNative * 100).toFixed(1)}%</td>
                              <td>{fixed(r.p50)}</td>
                              <td>{fixed(r.p95)}</td>
                              <td>{fixed(r.p99)}</td>
                              <td>{m ? m.readyMiB.toFixed(1) : "n/a"}</td>
                              <td>{m ? m.peakMiB.toFixed(1) : "n/a"}</td>
                              <td>{bootMs == null ? "n/a" : bootMs.toFixed(0)}</td>
                              <td>{(r.errorRate * 100).toFixed(3)}%</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              );
            })}
        </div>
      ))}
      {memoryRows.length > 0 && (
        <section>
          <h3>
            {mode === "aot"
              ? zh
                ? "AOT 模式内存占用（RSS）"
                : "AOT Memory Footprint (RSS)"
              : zh
                ? "非 AOT（JIT）模式内存占用（RSS）"
                : "Non-AOT (JIT) Memory Footprint (RSS)"}
          </h3>
          <figure className="bench-figure">
            <figcaption>
              {zh
                ? `柱高为峰值常驻集（MiB），按从低到高排序（越低越好），上方小字为启动后 Ready 值。Ready 取 ${memoryRows[0]?.samples ?? 3} 次独立进程的中位数，峰值取所有采样最大值。`
                : `Column height shows peak RSS (MiB), sorted low to high (lower is better), with Ready RSS above. Ready is the median of ${memoryRows[0]?.samples ?? 3} independent processes; peak is the maximum across samples.`}
            </figcaption>
            {(() => {
              const sortedMemory = [...memoryRows].sort(
                (a, b) => a.peakMiB - b.peakMiB || a.readyMiB - b.readyMiB,
              );
              const maxMemory = Math.max(...sortedMemory.map((item) => item.peakMiB), 1);
              return (
                <div className="bench-chart-scroll">
                  <div className="bench-chart">
                    <div className="bench-chart__plot">
                      {sortedMemory.map((row) => {
                        const heightPct = Math.max(2, (row.peakMiB / maxMemory) * 100);
                        const isSunx = row.framework === "sunx";
                        return (
                          <div
                            key={row.framework}
                            className={`bench-chart__col${isSunx ? " bench-chart__col--sunx" : ""}`}
                          >
                            <div
                              className="bench-chart__meta-top"
                              style={{ bottom: `calc(${heightPct}% + 6px)` }}
                            >
                              <span className="bench-chart__value">
                                {row.peakMiB.toFixed(1)} MiB
                              </span>
                              <span className="bench-chart__subvalue">
                                {row.readyMiB.toFixed(1)} {zh ? "启动" : "ready"}
                              </span>
                            </div>
                            <div
                              className="bench-chart__bar"
                              style={{
                                height: `${heightPct}%`,
                                background: colors[row.framework],
                              }}
                              aria-hidden="true"
                            />
                          </div>
                        );
                      })}
                    </div>
                    <ol className="bench-chart__labels" role="list">
                      {sortedMemory.map((row) => (
                        <li
                          key={row.framework}
                          className={`bench-chart__label${row.framework === "sunx" ? " bench-chart__label--sunx" : ""}`}
                        >
                          {shortLabels.get(row.framework)}
                          <span className="bench-chart__version">
                            {versions.get(row.framework)}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                </div>
              );
            })()}
          </figure>
        </section>
      )}
      {mode === "aot" && aotArtifacts.length > 0 && (
        <section>
          <h3>{zh ? "AOT 编译产物耗时与单文件体积" : "AOT Build Time & Standalone Binary Size"}</h3>
          <div
            className="bench-table-scroll"
            tabIndex={0}
            role="region"
            aria-labelledby={artifactsCaptionId}
          >
            <table className="bench-table">
              <caption id={artifactsCaptionId}>
                {zh
                  ? "Bun 1.5 Bun.build({ compile: { aot: true, trim: true } }) 实测构建耗时与原生可执行文件体积"
                  : "Measured Bun 1.5 Bun.build({ compile: { aot: true, trim: true } }) compile duration and standalone binary size"}
              </caption>
              <colgroup>
                <col style={{ width: "44%" }} />
                <col style={{ width: "28%" }} />
                <col style={{ width: "28%" }} />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">{zh ? "框架 / 版本" : "Framework / version"}</th>
                  <th scope="col">{zh ? "AOT 编译耗时（ms）" : "AOT Compile Time (ms)"}</th>
                  <th scope="col">{zh ? "单文件二进制体积（MiB）" : "Standalone Binary (MiB)"}</th>
                </tr>
              </thead>
              <tbody>
                {[...aotArtifacts]
                  .sort((a, b) => a.binaryMiB - b.binaryMiB)
                  .map((artifact) => (
                    <tr key={artifact.framework}>
                      <th scope="row">{names.get(artifact.framework)}</th>
                      <td>{formats.format(Math.round(artifact.compileMs))}</td>
                      <td>{artifact.binaryMiB.toFixed(1)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
