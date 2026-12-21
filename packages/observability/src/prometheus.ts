import type { Telemetry, TelemetryAttributes } from "./telemetry.ts";

/** Prometheus text exposition format 0.0.4 标准 `Content-Type`。 */
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** 默认 Prometheus 耗时直方图分桶边界（单位：毫秒）。 */
export const DEFAULT_PROMETHEUS_BUCKETS: readonly number[] = Object.freeze([
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000,
]);

/** `createPrometheusTelemetry()` 的可选配置项。 */
export interface PrometheusTelemetryOptions {
  /** 可选全局指标前缀（自动清洗并以下划线拼接，例如 `"sunx"` → `"sunx_http_server_requests"`）。 */
  readonly prefix?: string;
  /**
   * 默认直方图分桶上界列表（默认 `[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]` 毫秒）。
   * 会自动过滤非有限数值、去重并按升序排列。
   */
  readonly buckets?: readonly number[];
  /**
   * 按指标名（支持原始点分名或清洗后的下划线名）覆盖直方图分桶边界，
   * 例如 `{ "storage.operation.bytes": [1024, 16384, 262144, 1048576] }`。
   */
  readonly histogramBuckets?: Readonly<Record<string, readonly number[]>>;
  /**
   * 附加到所有导出时间序列的低基数静态默认标签（如 `{ service: "api" }`）。
   * 单次指标上报携带的同名标签优先级更高。
   */
  readonly defaultLabels?: TelemetryAttributes;
  /**
   * 全局最大时间序列基数上限（可选防爆保护）。
   * 当不同标签组合的总序列数达到上限时，新增标签组合会被静默丢弃（已有序列继续正常累加），防止高基数标签引发 OOM；
   * 省略或非正数表示不限制。
   */
  readonly maxSeries?: number;
  /**
   * 单个指标允许的最大时间序列数（默认 `2_000`）。
   * 防止单个高基数指标耗尽全局预算；传入非正数表示不限制单指标序列数。
   */
  readonly maxSeriesPerMetric?: number;
}

/** 零依赖 Prometheus text exposition 0.0.4 内存注册表与 `Telemetry` 适配器。 */
export interface PrometheusTelemetry extends Telemetry {
  counter(name: string, value?: number, attributes?: TelemetryAttributes): void;
  histogram(name: string, value: number, attributes?: TelemetryAttributes): void;
  gauge(name: string, value: number, attributes?: TelemetryAttributes): void;
  /** 因触达 `maxSeries` 或 `maxSeriesPerMetric` 基数上限而被丢弃的新时间序列次数。 */
  readonly droppedSeriesCount: number;
  /** 渲染确定性排序的 Prometheus 0.0.4 文本格式指标快照。 */
  render(): string;
  /** 清空注册表中全部已采集指标序列并重置 `droppedSeriesCount`。 */
  reset(): void;
  /** 创建返回 `Content-Type: text/plain; version=0.0.4; charset=utf-8` 的 HTTP 暴露处理器（适合挂载到 `/metrics`）。 */
  createHandler(): () => Response;
}

interface CounterMetric {
  readonly kind: "counter";
  readonly series: Map<string, number>;
}

interface GaugeMetric {
  readonly kind: "gauge";
  readonly series: Map<string, number>;
}

interface HistogramSeries {
  readonly bucketCounts: number[];
  count: number;
  sum: number;
}

interface HistogramMetric {
  readonly kind: "histogram";
  readonly buckets: readonly number[];
  readonly series: Map<string, HistogramSeries>;
}

type MetricEntry = CounterMetric | GaugeMetric | HistogramMetric;

const DEFAULT_MAX_SERIES_PER_METRIC = 2_000;
const MAX_METRIC_NAME_CACHE_SIZE = 4_096;

/** 码点字典序比较（不依赖系统 locale，确保跨环境输出完全确定）。 */
function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 将指标名清洗为合法 Prometheus 指标标识（`[a-zA-Z_:][a-zA-Z0-9_:]*`）。 */
function sanitizeMetricName(name: string, prefix?: string): string {
  const combined = prefix !== undefined ? `${prefix}_${name}` : name;
  const replaced = combined.replace(/[^a-zA-Z0-9_:]/g, "_");
  return /^[0-9]/.test(replaced) ? `_${replaced}` : replaced;
}

/** 将标签键清洗为合法 Prometheus 标签名（`[a-zA-Z_][a-zA-Z0-9_]*`）。 */
function sanitizeLabelName(key: string): string {
  const replaced = key.replace(/[^a-zA-Z0-9_]/g, "_");
  if (replaced.length === 0) return "";
  return /^[0-9]/.test(replaced) ? `_${replaced}` : replaced;
}

/** 按 Prometheus 0.0.4 文本格式规范转义标签值中的 `\`、`"` 与换行符 `\n`。 */
function escapeLabelValue(value: string): string {
  return value.replace(/[\\"\n]/g, (ch) => {
    if (ch === "\\") return "\\\\";
    if (ch === '"') return '\\"';
    return "\\n";
  });
}

/** 规范化并升序去重直方图分桶边界。 */
function normalizeBuckets(buckets: readonly number[] | undefined): readonly number[] {
  if (buckets === undefined) return DEFAULT_PROMETHEUS_BUCKETS;
  const unique = new Set<number>();
  for (const bound of buckets) {
    if (typeof bound === "number" && Number.isFinite(bound)) {
      unique.add(bound);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

/** 构造规范化且排序后的 Prometheus 标签串（不含外层花括号），同时作为唯一时间序列键。 */
function serializeLabels(
  defaultLabels: ReadonlyMap<string, string> | undefined,
  attributes: TelemetryAttributes | undefined,
  excludeLe: boolean,
): string {
  let merged: Map<string, string> | undefined;
  if (defaultLabels !== undefined && defaultLabels.size > 0) {
    merged = new Map(defaultLabels);
    if (excludeLe) {
      merged.delete("le");
    }
  }
  if (attributes !== undefined) {
    for (const [rawKey, rawValue] of Object.entries(attributes)) {
      if (rawValue === undefined) continue;
      const key = sanitizeLabelName(rawKey);
      if (key.length === 0 || (excludeLe && key === "le")) continue;
      if (merged === undefined) merged = new Map();
      merged.set(key, String(rawValue));
    }
  }
  if (merged === undefined || merged.size === 0) {
    return "";
  }
  const keys = [...merged.keys()].sort(compareCodePoint);
  const parts: string[] = [];
  for (const key of keys) {
    parts.push(`${key}="${escapeLabelValue(merged.get(key)!)}"`);
  }
  return parts.join(",");
}

/**
 * 创建零第三方依赖的 Prometheus text exposition 0.0.4 内存注册表与 `Telemetry` 适配器。
 *
 * - 支持 `counter` 与 `histogram`（默认毫秒耗时分桶 `[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]`）；
 * - 自动将点分/连字符指标名与标签名清洗为下划线格式，严格转义标签值中的 `\`、`"`、`\n`；
 * - 指标族与标签序列均按确定性码点顺序渲染，支持 `maxSeries` 基数防爆保护；
 * - 提供 `render()`、`reset()` 与可直接暴露 `/metrics` 的 `createHandler()`。
 */
export function createPrometheusTelemetry(
  options: PrometheusTelemetryOptions = {},
): PrometheusTelemetry {
  const rawPrefix =
    typeof options.prefix === "string" && options.prefix.length > 0 ? options.prefix : undefined;
  const defaultBuckets = normalizeBuckets(options.buckets);
  const maxSeries =
    typeof options.maxSeries === "number" &&
    Number.isFinite(options.maxSeries) &&
    options.maxSeries > 0
      ? Math.floor(options.maxSeries)
      : undefined;
  const maxSeriesPerMetric =
    options.maxSeriesPerMetric === undefined
      ? DEFAULT_MAX_SERIES_PER_METRIC
      : typeof options.maxSeriesPerMetric === "number" &&
          Number.isFinite(options.maxSeriesPerMetric) &&
          options.maxSeriesPerMetric > 0
        ? Math.floor(options.maxSeriesPerMetric)
        : undefined;

  const metricNameCache = new Map<string, string>();
  const resolveMetricName = (name: string): string => {
    const cached = metricNameCache.get(name);
    if (cached !== undefined) return cached;
    const sanitized = sanitizeMetricName(name, rawPrefix);
    if (metricNameCache.size < MAX_METRIC_NAME_CACHE_SIZE) {
      metricNameCache.set(name, sanitized);
    }
    return sanitized;
  };

  // 初始化期预清洗静态默认标签，避免热路径重复正则替换并隔离外部变更。
  let defaultLabels: Map<string, string> | undefined;
  if (options.defaultLabels !== undefined) {
    defaultLabels = new Map<string, string>();
    for (const [rawKey, rawValue] of Object.entries(options.defaultLabels)) {
      if (rawValue === undefined) continue;
      const key = sanitizeLabelName(rawKey);
      if (key.length > 0) {
        defaultLabels.set(key, String(rawValue));
      }
    }
  }

  // 预规范化按指标名覆盖的分桶表，同时索引原始名与清洗名以便 O(1) 查找。
  const customBuckets = new Map<string, readonly number[]>();
  if (options.histogramBuckets !== undefined) {
    for (const [rawName, bounds] of Object.entries(options.histogramBuckets)) {
      if (rawName.length === 0) continue;
      const normalized = normalizeBuckets(bounds);
      customBuckets.set(rawName, normalized);
      customBuckets.set(sanitizeMetricName(rawName), normalized);
      if (rawPrefix !== undefined) {
        customBuckets.set(sanitizeMetricName(rawName, rawPrefix), normalized);
      }
    }
  }

  // HTTP 桥接会复用冻结的低基数标签；可变对象仍逐次序列化，le 过滤分别缓存。
  const frozenLabels = [
    new WeakMap<TelemetryAttributes, string>(),
    new WeakMap<TelemetryAttributes, string>(),
  ] as const;
  const labels = (attrs: TelemetryAttributes | undefined, excludeLe: boolean): string => {
    if (!attrs || !Object.isFrozen(attrs)) return serializeLabels(defaultLabels, attrs, excludeLe);
    const cache = frozenLabels[excludeLe ? 1 : 0];
    let key = cache.get(attrs);
    if (key === undefined) {
      key = serializeLabels(defaultLabels, attrs, excludeLe);
      cache.set(attrs, key);
    }
    return key;
  };
  const metrics = new Map<string, MetricEntry>();
  let totalSeries = 0;
  let droppedSeriesCount = 0;

  const resolveBuckets = (rawName: string, metricName: string): readonly number[] =>
    customBuckets.get(rawName) ?? customBuckets.get(metricName) ?? defaultBuckets;

  const canAddSeries = (metricSeriesCount: number): boolean => {
    if (maxSeries !== undefined && totalSeries >= maxSeries) {
      droppedSeriesCount++;
      return false;
    }
    if (maxSeriesPerMetric !== undefined && metricSeriesCount >= maxSeriesPerMetric) {
      droppedSeriesCount++;
      return false;
    }
    return true;
  };

  const counter = (name: string, value = 1, attributes?: TelemetryAttributes): void => {
    if (typeof name !== "string" || name.length === 0) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;

    const metricName = resolveMetricName(name);
    const existing = metrics.get(metricName);
    if (existing !== undefined && existing.kind !== "counter") return;

    const labelKey = labels(attributes, false);
    if (existing !== undefined) {
      const current = existing.series.get(labelKey);
      if (current !== undefined) {
        existing.series.set(labelKey, current + value);
        return;
      }
      if (!canAddSeries(existing.series.size)) return;
      existing.series.set(labelKey, value);
      totalSeries++;
      return;
    }

    if (!canAddSeries(0)) return;
    const series = new Map<string, number>();
    series.set(labelKey, value);
    metrics.set(metricName, { kind: "counter", series });
    totalSeries++;
  };

  const gauge = (name: string, value: number, attributes?: TelemetryAttributes): void => {
    if (typeof name !== "string" || name.length === 0) return;
    if (typeof value !== "number" || !Number.isFinite(value)) return;

    const metricName = resolveMetricName(name);
    const existing = metrics.get(metricName);
    if (existing !== undefined && existing.kind !== "gauge") return;

    const labelKey = labels(attributes, false);
    if (existing !== undefined) {
      if (!existing.series.has(labelKey) && !canAddSeries(existing.series.size)) return;
      if (!existing.series.has(labelKey)) totalSeries++;
      existing.series.set(labelKey, value);
      return;
    }

    if (!canAddSeries(0)) return;
    const series = new Map<string, number>();
    series.set(labelKey, value);
    metrics.set(metricName, { kind: "gauge", series });
    totalSeries++;
  };

  const histogram = (name: string, value: number, attributes?: TelemetryAttributes): void => {
    if (typeof name !== "string" || name.length === 0) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;

    const metricName = resolveMetricName(name);
    const existing = metrics.get(metricName);
    if (existing !== undefined && existing.kind !== "histogram") return;

    const labelKey = labels(attributes, true);
    let metric: HistogramMetric;
    let seriesEntry: HistogramSeries | undefined;

    if (existing !== undefined) {
      metric = existing;
      seriesEntry = existing.series.get(labelKey);
      if (seriesEntry === undefined) {
        if (!canAddSeries(existing.series.size)) return;
        seriesEntry = {
          bucketCounts: new Array<number>(existing.buckets.length).fill(0),
          count: 0,
          sum: 0,
        };
        existing.series.set(labelKey, seriesEntry);
        totalSeries++;
      }
    } else {
      if (!canAddSeries(0)) return;
      const buckets = resolveBuckets(name, metricName);
      seriesEntry = {
        bucketCounts: new Array<number>(buckets.length).fill(0),
        count: 0,
        sum: 0,
      };
      const series = new Map<string, HistogramSeries>();
      series.set(labelKey, seriesEntry);
      metric = { kind: "histogram", buckets, series };
      metrics.set(metricName, metric);
      totalSeries++;
    }

    seriesEntry.count++;
    seriesEntry.sum += value;
    for (let i = 0; i < metric.buckets.length; i++) {
      if (value <= metric.buckets[i]!) {
        seriesEntry.bucketCounts[i]!++;
        break;
      }
    }
  };

  const render = (): string => {
    if (metrics.size === 0) return "";
    const blocks: string[] = [];
    const metricNames = [...metrics.keys()].sort(compareCodePoint);

    for (const metricName of metricNames) {
      const entry = metrics.get(metricName)!;
      const lines: string[] = [`# TYPE ${metricName} ${entry.kind}`];
      const seriesKeys = [...entry.series.keys()].sort(compareCodePoint);

      if (entry.kind === "counter" || entry.kind === "gauge") {
        for (const labelKey of seriesKeys) {
          const val = entry.series.get(labelKey)!;
          lines.push(
            labelKey.length === 0 ? `${metricName} ${val}` : `${metricName}{${labelKey}} ${val}`,
          );
        }
      } else {
        for (const labelKey of seriesKeys) {
          const sample = entry.series.get(labelKey)!;
          const labelPrefix = labelKey.length === 0 ? "" : `${labelKey},`;
          let cumulative = 0;
          for (let i = 0; i < entry.buckets.length; i++) {
            cumulative += sample.bucketCounts[i]!;
            lines.push(
              `${metricName}_bucket{${labelPrefix}le="${entry.buckets[i]}"} ${cumulative}`,
            );
          }
          lines.push(`${metricName}_bucket{${labelPrefix}le="+Inf"} ${sample.count}`);
          const suffix = labelKey.length === 0 ? "" : `{${labelKey}}`;
          lines.push(`${metricName}_sum${suffix} ${sample.sum}`);
          lines.push(`${metricName}_count${suffix} ${sample.count}`);
        }
      }
      blocks.push(lines.join("\n"));
    }

    return `${blocks.join("\n\n")}\n`;
  };

  const reset = (): void => {
    metrics.clear();
    totalSeries = 0;
    droppedSeriesCount = 0;
  };

  const createHandler = (): (() => Response) => () =>
    new Response(render(), {
      status: 200,
      headers: {
        "content-type": PROMETHEUS_CONTENT_TYPE,
        "cache-control": "no-store",
      },
    });

  return {
    counter,
    histogram,
    gauge,
    get droppedSeriesCount(): number {
      return droppedSeriesCount;
    },
    render,
    reset,
    createHandler,
  };
}
