---
title: 自定义观测后端
---

# 自定义观测后端

当你需要对接 DogStatsD / 自研指标网关，或在单元测试中直接断言指标与 Span 时，可以直接实现极简的 `Telemetry` 接口，无需绑定任何第三方 SDK。

---

## 示例 1：零依赖 StatsD / DogStatsD 指标适配器

```ts
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "@sunxjs/observability";

export interface StatsdTelemetryOptions {
  readonly prefix?: string;
  readonly defaultTags?: TelemetryAttributes;
  readonly send: (line: string) => void;
}

function formatTags(
  defaults: TelemetryAttributes | undefined,
  attributes: TelemetryAttributes | undefined,
): string {
  const merged: Record<string, string | number | boolean> = {};
  for (const source of [defaults, attributes]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  const pairs = Object.entries(merged)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${String(v).replace(/[,|\n]/g, "_")}`);
  return pairs.length > 0 ? `|#${pairs.join(",")}` : "";
}

export function createStatsdTelemetry(options: StatsdTelemetryOptions): Telemetry {
  const prefix = options.prefix ? `${options.prefix}.` : "";

  return {
    counter(name, value = 1, attributes) {
      // 忽略 NaN、Infinity 或负数，防止破坏监控后端
      if (!Number.isFinite(value) || value < 0) return;
      const tags = formatTags(options.defaultTags, attributes);
      safeTelemetry(() => options.send(`${prefix}${name}:${value}|c${tags}`));
    },
    histogram(name, value, attributes) {
      if (!Number.isFinite(value)) return;
      const tags = formatTags(options.defaultTags, attributes);
      safeTelemetry(() => options.send(`${prefix}${name}:${value}|h${tags}`));
    },
  };
}
```

## 示例 2：单元测试内存断言适配器（`createInMemoryTelemetry`）

无需启动 Prometheus 或 OTel Collector，直接在 `bun test` 中断言 4xx 不计入错误、低基数标签无泄露、所有 Span 正确 `end()`：

```ts
import type {
  Telemetry,
  TelemetryAttributes,
  TelemetrySpan,
  TelemetryStartSpanOptions,
} from "@sunxjs/observability";

export interface RecordedMetric {
  readonly name: string;
  readonly value: number;
  readonly attributes?: TelemetryAttributes;
}

export interface RecordedSpan {
  readonly name: string;
  readonly kind?: string;
  attributes: TelemetryAttributes;
  error?: unknown;
  ended: boolean;
}

export function createInMemoryTelemetry() {
  const counters: RecordedMetric[] = [];
  const histograms: RecordedMetric[] = [];
  const spans: RecordedSpan[] = [];

  const telemetry: Telemetry = {
    startSpan(name: string, attributes?: TelemetryAttributes, options?: TelemetryStartSpanOptions): TelemetrySpan {
      const record: RecordedSpan = { name, kind: options?.kind, attributes: { ...attributes }, ended: false };
      spans.push(record);
      return {
        setAttributes(attrs) {
          record.attributes = { ...record.attributes, ...attrs };
        },
        recordError(err) {
          record.error = err;
        },
        end(attrs) {
          if (attrs) record.attributes = { ...record.attributes, ...attrs };
          record.ended = true;
        },
      };
    },
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };

  return {
    telemetry,
    counters,
    histograms,
    spans,
    countOf(name: string, match?: Partial<Record<string, string | number | boolean>>): number {
      return counters
        .filter((item) => {
          if (item.name !== name) return false;
          if (!match) return true;
          return Object.entries(match).every(([k, v]) => item.attributes?.[k] === v);
        })
        .reduce((sum, item) => sum + item.value, 0);
    },
    reset() {
      counters.length = 0;
      histograms.length = 0;
      spans.length = 0;
    },
  };
}
```

---

## 延伸阅读

- [总览](./)
- [子系统桥接](./subsystem-bridges)
- [Prometheus 指标](./prometheus)
- [OpenTelemetry 适配](./opentelemetry)
- [结构化日志（`@sunxjs/logger`）](/ops/logger)
