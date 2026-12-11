import { useState } from "react";
import snapshot from "./http-benchmark.json";
import "./benchmark-chart.css";

const workloads = [
  ["json", "GET /json"],
  ["params", "GET /users/:id"],
  ["post", "POST /echo"],
  ["middleware", "GET /mw"],
] as const;
const colors: Record<string, string> = {
  native: "#64748b",
  sunx: "#ff7a00",
  dunx: "#3b82f6",
  elysia: "#8b5cf6",
  hono: "#10b981",
  nest: "#e0234e",
};
const formats = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
type Row = Omit<(typeof snapshot.summary)[number], "p50" | "p95" | "p99"> & {
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
};
type Metric = "rps" | "ratio" | "p99";
const fixed = (value: number | null | undefined, digits = 3) =>
  value == null ? "n/a" : value.toFixed(digits);

function metricValue(row: Row, metric: Metric) {
  if (metric === "ratio") return row.relativeToNative * 100;
  if (metric === "p99") return row.p99 ?? 0;
  return row.rps;
}
function metricText(row: Row, metric: Metric) {
  if (metric === "ratio") return `${(row.relativeToNative * 100).toFixed(1)}%`;
  if (metric === "rps") return formats.format(row.rps);
  return `${fixed(row.p99)} ms`;
}
const names = new Map(
  snapshot.frameworks.map(({ key, label, version }) => [key, `${label} ${version}`]),
);
type MemoryRow = {
  readonly framework: string;
  readonly readyMiB: number;
  readonly peakMiB: number;
  readonly samples: number;
};
const memoryRows = ((snapshot as { memory?: readonly MemoryRow[] }).memory ?? []).slice();
const memoryByFramework = new Map(memoryRows.map((row) => [row.framework, row]));

export function BenchmarkChart({ lang = "zh" }: { lang?: "zh" | "en" }) {
  const zh = lang === "zh";
  const levels = snapshot.config.concurrency;
  const [concurrency, setConcurrency] = useState<number>(
    levels.includes(50) ? 50 : (levels[0] ?? 10),
  );
  const [metric, setMetric] = useState<Metric>("ratio");
  const metrics: Record<Metric, string> = {
    ratio: zh ? "相对原生 (%)" : "vs native (%)",
    rps: "req/s",
    p99: "p99 (ms)",
  };
  const tabId = (c: number) => `bench-tab-${c}`;
  const panelId = (c: number) => `bench-panel-${c}`;
  const heavySamples = (snapshot.config as { heavySamples?: number }).heavySamples;
  const samplesFor = (c: number) =>
    c >= 1000 ? (heavySamples ?? snapshot.config.samples) : snapshot.config.samples;
  const selectTab = (index: number) => {
    const next = levels[(index + levels.length) % levels.length]!;
    setConcurrency(next);
    document.getElementById(tabId(next))?.focus();
  };

  return (
    <>
      <div className="bench-controls">
        <p className="bench-controls__meta">
          {snapshot.date.slice(0, 10)} UTC · Bun {snapshot.bun} · {snapshot.oha} ·{" "}
          {snapshot.platform} {snapshot.release} {snapshot.arch} · {snapshot.cpu} ·{" "}
          {(snapshot.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB
        </p>
        <p className="bench-controls__meta">
          {zh ? "每轮每个场景预热" : "Warmup per workload per round"}:{" "}
          {snapshot.config.warmupSeconds}s · {snapshot.config.samples} ×{" "}
          {snapshot.config.durationSeconds}s
          {heavySamples === undefined
            ? ""
            : zh
              ? `（并发 ≥1000 取 ${heavySamples} 次）`
              : ` (c ≥ 1000: ${heavySamples} samples)`}{" "}
          · {snapshot.config.httpVersion}
        </p>
        <div className="bench-controls__row">
          <span className="bench-controls__label" id="bench-concurrency-label">
            {zh ? "并发数" : "Concurrency"}
          </span>
          <div role="tablist" className="bench-segmented" aria-labelledby="bench-concurrency-label">
            {levels.map((c) => (
              <button
                type="button"
                role="tab"
                key={c}
                id={tabId(c)}
                className="bench-segmented__item"
                aria-selected={concurrency === c}
                aria-controls={panelId(c)}
                tabIndex={concurrency === c ? 0 : -1}
                onClick={() => setConcurrency(c)}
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
          <span className="bench-controls__label" id="bench-metric-label">
            {zh ? "图表指标" : "Chart metric"}
          </span>
          <div role="group" className="bench-segmented" aria-labelledby="bench-metric-label">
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
          {workloads.map(([key, label]) => {
            const rows = (
              snapshot.summary.filter((r) => r.workload === key && r.concurrency === c) as Row[]
            ).sort((a, b) => b.rps - a.rps);
            const max = Math.max(...rows.map((r) => metricValue(r, metric)), 1);
            const title = `${label}${key === "middleware" ? (zh ? "（三层中间件）" : " (3 middleware)") : ""} · c = ${c}`;
            return (
              <section key={key}>
                <h3>{title}</h3>
                <figure>
                  <figcaption>
                    {zh
                      ? `条形长度按「${metrics[metric]}」等比缩放${metric === "ratio" ? "，100% 为原生 Bun.serve" : ""}`
                      : `Bars scale by "${metrics[metric]}"${metric === "ratio" ? "; 100% is native Bun.serve" : ""}`}
                  </figcaption>
                  <ol style={{ listStyle: "none", padding: 0, margin: "1rem 0" }}>
                    {rows.map((r) => {
                      const width = Math.max(1.5, (metricValue(r, metric) / max) * 100);
                      return (
                        <li key={r.framework} style={{ marginBlockEnd: 10 }}>
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              gap: 12,
                              fontSize: "0.9em",
                            }}
                          >
                            <span>{names.get(r.framework)}</span>
                            <span>
                              {metricText(r, metric)}
                              {metric !== "ratio"
                                ? ` · ${(r.relativeToNative * 100).toFixed(1)}% ${zh ? "相对原生" : "vs native"}`
                                : ""}
                            </span>
                          </div>
                          <div
                            aria-hidden="true"
                            style={{
                              height: 10,
                              marginBlockStart: 3,
                              borderRadius: 5,
                              background: "rgba(127, 127, 127, 0.18)",
                            }}
                          >
                            <div
                              style={{
                                width: `${width}%`,
                                height: "100%",
                                borderRadius: 5,
                                background: colors[r.framework],
                              }}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </figure>
                <div
                  style={{ overflowX: "auto" }}
                  tabIndex={0}
                  role="region"
                  aria-labelledby={`${key}-${c}-caption`}
                >
                  <table className="bench-table">
                    <caption id={`${key}-${c}-caption`}>
                      {zh ? "各框架中位数" : "Medians by framework"} · {samplesFor(c)} ×{" "}
                      {snapshot.config.durationSeconds}s · {title}
                      {memoryRows.length > 0 &&
                        (zh
                          ? " · 内存为每框架独立进程的峰值 RSS，与工作负载无关"
                          : " · Memory is peak RSS of each framework's dedicated process, independent of workload")}
                    </caption>
                    <colgroup>
                      <col style={{ width: "24%" }} />
                      <col style={{ width: "8%" }} />
                      <col style={{ width: "11%" }} />
                      <col style={{ width: "9%" }} />
                      <col style={{ width: "9%" }} />
                      <col style={{ width: "9%" }} />
                      <col style={{ width: "13%" }} />
                      <col style={{ width: "9%" }} />
                    </colgroup>
                    <thead>
                      <tr>
                        {[
                          zh ? "框架 / 版本" : "Framework / version",
                          "req/s",
                          metrics.ratio,
                          "p50 ms",
                          "p95 ms",
                          "p99 ms",
                          zh ? "使用内存 (MiB)" : "Memory (MiB)",
                          zh ? "错误率" : "Errors",
                        ].map((heading, i) => (
                          <th key={i} scope="col">
                            {heading}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.framework}>
                          <th scope="row">{names.get(r.framework)}</th>
                          <td>{formats.format(r.rps)}</td>
                          <td>{(r.relativeToNative * 100).toFixed(1)}%</td>
                          <td>{fixed(r.p50)}</td>
                          <td>{fixed(r.p95)}</td>
                          <td>{fixed(r.p99)}</td>
                          <td>
                            {(() => {
                              const m = memoryByFramework.get(r.framework);
                              return m ? m.peakMiB.toFixed(1) : "n/a";
                            })()}
                          </td>
                          <td>{(r.errorRate * 100).toFixed(3)}%</td>
                        </tr>
                      ))}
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
          <h3>{zh ? "内存占用（RSS）" : "Memory (RSS)"}</h3>
          <figure>
            <figcaption>
              {zh
                ? `峰值常驻集；括号内为启动并校验完成后的 Ready 值。Ready 取 ${memoryRows[0]!.samples} 次独立进程的中位数，峰值取所有采样最大值。`
                : `Peak resident set; the parenthesized value is Ready after startup and validation. Ready is the median of ${memoryRows[0]!.samples} independent processes; peak is the maximum across samples.`}
            </figcaption>
            <ol style={{ listStyle: "none", padding: 0, margin: "1rem 0" }}>
              {[...memoryRows]
                .sort((a, b) => b.peakMiB - a.peakMiB)
                .map((row) => {
                  const max = Math.max(...memoryRows.map((item) => item.peakMiB), 1);
                  const width = Math.max(1.5, (row.peakMiB / max) * 100);
                  return (
                    <li key={row.framework} style={{ marginBlockEnd: 10 }}>
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          gap: 12,
                          fontSize: "0.9em",
                        }}
                      >
                        <span>{names.get(row.framework)}</span>
                        <span>
                          {row.peakMiB.toFixed(1)} MiB{" "}
                          <span style={{ opacity: 0.7 }}>
                            ({row.readyMiB.toFixed(1)} {zh ? "MiB 启动后" : "MiB ready"})
                          </span>
                        </span>
                      </div>
                      <div
                        aria-hidden="true"
                        style={{
                          height: 10,
                          marginBlockStart: 3,
                          borderRadius: 5,
                          background: "rgba(127, 127, 127, 0.18)",
                        }}
                      >
                        <div
                          style={{
                            width: `${width}%`,
                            height: "100%",
                            borderRadius: 5,
                            background: colors[row.framework],
                          }}
                        />
                      </div>
                    </li>
                  );
                })}
            </ol>
          </figure>
          <div
            style={{ overflowX: "auto" }}
            tabIndex={0}
            role="region"
            aria-labelledby="bench-memory-caption"
          >
            <table className="bench-table">
              <caption id="bench-memory-caption">
                {zh ? "各框架常驻内存中位数" : "Median resident memory by framework"}
              </caption>
              <colgroup>
                <col style={{ width: "52%" }} />
                <col style={{ width: "24%" }} />
                <col style={{ width: "24%" }} />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">{zh ? "框架 / 版本" : "Framework / version"}</th>
                  <th scope="col">{zh ? "启动后 RSS（MiB）" : "Ready RSS (MiB)"}</th>
                  <th scope="col">{zh ? "峰值 RSS（MiB）" : "Peak RSS (MiB)"}</th>
                </tr>
              </thead>
              <tbody>
                {[...memoryRows]
                  .sort((a, b) => b.peakMiB - a.peakMiB)
                  .map((row) => (
                    <tr key={row.framework}>
                      <th scope="row">{names.get(row.framework)}</th>
                      <td>{row.readyMiB.toFixed(1)}</td>
                      <td>{row.peakMiB.toFixed(1)}</td>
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
