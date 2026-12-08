import { useState, type CSSProperties } from "react";

type Concurrency = 10 | 50;
type Metric = "ratio" | "rps" | "p99";

interface FrameworkResult {
  readonly key: "native" | "sunx" | "dunx" | "elysia" | "hono";
  readonly name: string;
  readonly version: string;
  readonly rps: number;
  readonly ratio: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}

interface WorkloadData {
  readonly id: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly c10: readonly FrameworkResult[];
  readonly c50: readonly FrameworkResult[];
}

// Data sourced verbatim from packages/http/bench/RESULTS.md (Bun 1.4.4, oha 1.15.0, 5 samples x 1.5s, 0.000% errors)
const WORKLOADS: readonly WorkloadData[] = [
  {
    id: "json",
    labelZh: "GET JSON（静态路由）",
    labelEn: "GET JSON (Static Route)",
    c10: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 25771,
        ratio: 100,
        p50: 0.366,
        p95: 0.505,
        p99: 0.716,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 25530,
        ratio: 99,
        p50: 0.367,
        p95: 0.508,
        p99: 0.793,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 25971,
        ratio: 101,
        p50: 0.36,
        p95: 0.504,
        p99: 0.709,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 25421,
        ratio: 99,
        p50: 0.371,
        p95: 0.508,
        p99: 0.708,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 25185,
        ratio: 98,
        p50: 0.374,
        p95: 0.512,
        p99: 0.698,
      },
    ],
    c50: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 14974,
        ratio: 100,
        p50: 3.092,
        p95: 4.871,
        p99: 6.466,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 15164,
        ratio: 101,
        p50: 3.058,
        p95: 4.949,
        p99: 6.256,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 14895,
        ratio: 99,
        p50: 3.04,
        p95: 5.1,
        p99: 8.211,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 13192,
        ratio: 88,
        p50: 3.396,
        p95: 5.833,
        p99: 7.646,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 14169,
        ratio: 95,
        p50: 3.253,
        p95: 5.351,
        p99: 6.994,
      },
    ],
  },
  {
    id: "params",
    labelZh: "GET 路由参数（/users/:id）",
    labelEn: "GET Route Params (/users/:id)",
    c10: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 25519,
        ratio: 100,
        p50: 0.371,
        p95: 0.506,
        p99: 0.673,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 25607,
        ratio: 100,
        p50: 0.37,
        p95: 0.505,
        p99: 0.683,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 28805,
        ratio: 113,
        p50: 0.328,
        p95: 0.453,
        p99: 0.649,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 25213,
        ratio: 99,
        p50: 0.375,
        p95: 0.508,
        p99: 0.716,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 24909,
        ratio: 98,
        p50: 0.379,
        p95: 0.524,
        p99: 0.724,
      },
    ],
    c50: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 25308,
        ratio: 100,
        p50: 1.899,
        p95: 2.369,
        p99: 2.722,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 25161,
        ratio: 99,
        p50: 1.896,
        p95: 2.433,
        p99: 2.825,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 25536,
        ratio: 101,
        p50: 1.88,
        p95: 2.366,
        p99: 2.777,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 24874,
        ratio: 98,
        p50: 1.932,
        p95: 2.441,
        p99: 2.84,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 24447,
        ratio: 97,
        p50: 1.959,
        p95: 2.47,
        p99: 2.856,
      },
    ],
  },
  {
    id: "post",
    labelZh: "POST JSON（请求体解析）",
    labelEn: "POST JSON (Body Parsing)",
    c10: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 24166,
        ratio: 100,
        p50: 0.387,
        p95: 0.544,
        p99: 0.761,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 24212,
        ratio: 100,
        p50: 0.386,
        p95: 0.545,
        p99: 0.768,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 24638,
        ratio: 102,
        p50: 0.381,
        p95: 0.537,
        p99: 0.763,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 23842,
        ratio: 99,
        p50: 0.393,
        p95: 0.549,
        p99: 0.783,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 23747,
        ratio: 98,
        p50: 0.396,
        p95: 0.554,
        p99: 0.771,
      },
    ],
    c50: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 23552,
        ratio: 100,
        p50: 2.034,
        p95: 2.635,
        p99: 3.047,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 23351,
        ratio: 99,
        p50: 2.042,
        p95: 2.708,
        p99: 3.109,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 23846,
        ratio: 101,
        p50: 1.997,
        p95: 2.595,
        p99: 2.926,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 23007,
        ratio: 98,
        p50: 2.067,
        p95: 2.731,
        p99: 3.196,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 13250,
        ratio: 56,
        p50: 3.617,
        p95: 5.762,
        p99: 8.975,
      },
    ],
  },
  {
    id: "middleware",
    labelZh: "GET + 3 层中间件链",
    labelEn: "GET + 3 Middleware Layers",
    c10: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 13965,
        ratio: 100,
        p50: 0.638,
        p95: 1.226,
        p99: 1.904,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 12897,
        ratio: 92,
        p50: 0.664,
        p95: 1.405,
        p99: 2.236,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 13646,
        ratio: 98,
        p50: 0.64,
        p95: 1.199,
        p99: 1.946,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 12788,
        ratio: 92,
        p50: 0.684,
        p95: 1.412,
        p99: 2.069,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 11742,
        ratio: 84,
        p50: 0.723,
        p95: 1.573,
        p99: 2.457,
      },
    ],
    c50: [
      {
        key: "native",
        name: "Bun.serve",
        version: "Bun 1.4.4",
        rps: 12932,
        ratio: 100,
        p50: 3.472,
        p95: 6.135,
        p99: 7.854,
      },
      {
        key: "sunx",
        name: "@sunx/http",
        version: "workspace",
        rps: 12578,
        ratio: 97,
        p50: 3.662,
        p95: 6.269,
        p99: 8.597,
      },
      {
        key: "dunx",
        name: "@dunx/http",
        version: "3.10.6",
        rps: 13031,
        ratio: 101,
        p50: 3.531,
        p95: 5.646,
        p99: 7.415,
      },
      {
        key: "elysia",
        name: "ElysiaJS",
        version: "2.0.0-beta.32",
        rps: 12077,
        ratio: 93,
        p50: 3.817,
        p95: 6.242,
        p99: 8.872,
      },
      {
        key: "hono",
        name: "Hono",
        version: "4.13.22",
        rps: 12130,
        ratio: 94,
        p50: 3.962,
        p95: 6.787,
        p99: 8.497,
      },
    ],
  },
];

const BAR_COLORS: Record<FrameworkResult["key"], string> = {
  sunx: "linear-gradient(90deg, #ff7a00 0%, #e52e71 100%)",
  native: "#64748b",
  dunx: "#3b82f6",
  elysia: "#8b5cf6",
  hono: "#10b981",
};

export function BenchmarkChart({ lang = "zh" }: { lang?: "zh" | "en" }) {
  const [concurrency, setConcurrency] = useState<Concurrency>(50);
  const [metric, setMetric] = useState<Metric>("ratio");
  const isZh = lang === "zh";

  const buttonStyle = (active: boolean): CSSProperties => ({
    padding: "6px 12px",
    borderRadius: "6px",
    border: active ? "1px solid #ff6b00" : "1px solid var(--rp-c-divider-light, #e2e8f0)",
    background: active ? "rgba(255, 107, 0, 0.12)" : "transparent",
    color: active ? "#ff6b00" : "var(--rp-c-text-2, #64748b)",
    fontWeight: active ? 600 : 500,
    fontSize: "13px",
    cursor: "pointer",
    transition: "all 0.15s ease",
  });

  return (
    <div
      style={{
        margin: "20px 0 28px",
        padding: "20px",
        borderRadius: "12px",
        border: "1px solid var(--rp-c-divider-light, #e2e8f0)",
        background: "var(--rp-c-bg-soft, #f8fafc)",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "12px",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "18px",
          paddingBottom: "14px",
          borderBottom: "1px solid var(--rp-c-divider-light, #e2e8f0)",
        }}
      >
        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: "13px", fontWeight: 600, color: "var(--rp-c-text-1)" }}>
            {isZh ? "并发数：" : "Concurrency:"}
          </span>
          <button
            type="button"
            style={buttonStyle(concurrency === 50)}
            onClick={() => setConcurrency(50)}
          >
            c = 50
          </button>
          <button
            type="button"
            style={buttonStyle(concurrency === 10)}
            onClick={() => setConcurrency(10)}
          >
            c = 10
          </button>
        </div>

        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: "13px", fontWeight: 600, color: "var(--rp-c-text-1)" }}>
            {isZh ? "指标：" : "Metric:"}
          </span>
          <button
            type="button"
            style={buttonStyle(metric === "ratio")}
            onClick={() => setMetric("ratio")}
          >
            {isZh ? "相对原生 (%)" : "vs Native (%)"}
          </button>
          <button
            type="button"
            style={buttonStyle(metric === "rps")}
            onClick={() => setMetric("rps")}
          >
            {isZh ? "吞吐 (req/s)" : "Throughput (req/s)"}
          </button>
          <button
            type="button"
            style={buttonStyle(metric === "p99")}
            onClick={() => setMetric("p99")}
          >
            {isZh ? "p99 延迟 (ms ↓)" : "p99 Latency (ms ↓)"}
          </button>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
          gap: "18px",
        }}
      >
        {WORKLOADS.map((workload) => {
          const rows = concurrency === 50 ? workload.c50 : workload.c10;
          const maxVal =
            metric === "ratio"
              ? Math.max(105, ...rows.map((r) => r.ratio))
              : metric === "rps"
                ? Math.max(...rows.map((r) => r.rps))
                : Math.max(...rows.map((r) => r.p99));

          return (
            <div
              key={workload.id}
              style={{
                padding: "14px 16px",
                borderRadius: "10px",
                background: "var(--rp-c-bg, #ffffff)",
                border: "1px solid var(--rp-c-divider-light, #e2e8f0)",
              }}
            >
              <div
                style={{
                  fontSize: "14px",
                  fontWeight: 600,
                  marginBottom: "12px",
                  color: "var(--rp-c-text-1)",
                }}
              >
                {isZh ? workload.labelZh : workload.labelEn}
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "9px" }}>
                {rows.map((row) => {
                  const val = metric === "ratio" ? row.ratio : metric === "rps" ? row.rps : row.p99;
                  const pct = Math.max(6, Math.min(100, (val / maxVal) * 100));
                  const display =
                    metric === "ratio"
                      ? `${row.ratio}%`
                      : metric === "rps"
                        ? row.rps.toLocaleString("en-US")
                        : `${row.p99.toFixed(3)} ms`;
                  const isSunx = row.key === "sunx";

                  return (
                    <div key={row.key}>
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          fontSize: "12.5px",
                          marginBottom: "3px",
                          fontWeight: isSunx ? 700 : 500,
                          color: isSunx ? "#ff6b00" : "var(--rp-c-text-1)",
                        }}
                      >
                        <span>
                          {row.name}
                          <span
                            style={{
                              fontSize: "11px",
                              opacity: 0.65,
                              marginLeft: "6px",
                              fontWeight: 400,
                            }}
                          >
                            {row.version}
                          </span>
                        </span>
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>{display}</span>
                      </div>
                      <div
                        style={{
                          height: "8px",
                          borderRadius: "999px",
                          background: "var(--rp-c-bg-mute, rgba(148,163,184,0.18))",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            width: `${pct}%`,
                            height: "100%",
                            borderRadius: "999px",
                            background: BAR_COLORS[row.key],
                            transition: "width 0.25s ease",
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ marginTop: "14px", fontSize: "12px", color: "var(--rp-c-text-2, #64748b)" }}>
        {isZh
          ? "说明：数据来自仓库实测脚本 packages/http/bench/http-framework.bench.ts（Bun 1.4.4 / Windows x64 i5-13400 / oha 1.15.0 / 5 次采样 × 1.5s / 错误率 0.000%）。吞吐与相对原生越高越好，p99 延迟越低越好。"
          : "Source: packages/http/bench/http-framework.bench.ts (Bun 1.4.4 / Windows x64 i5-13400 / oha 1.15.0 / 5 samples × 1.5s / 0.000% error rate). Higher is better for ratio & req/s; lower is better for p99 latency."}
      </div>
    </div>
  );
}
