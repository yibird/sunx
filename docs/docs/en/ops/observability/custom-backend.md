---
title: Custom Backend
---

# Custom Backend

When you need to integrate DogStatsD, a custom metrics gateway, or unit-test spies, implement the minimal `Telemetry` interface directly with no third-party SDK lock-in.

---

## Example 1: Zero-Dependency StatsD / DogStatsD Adapter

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

## Example 2: In-Memory Test Adapter (`createInMemoryTelemetry`)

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

## Further Reading

- [Overview](./)
- [Subsystem Bridges](./subsystem-bridges)
- [Prometheus Metrics](./prometheus)
- [OpenTelemetry Adapter](./opentelemetry)
- [Structured Logging (`@sunxjs/logger`)](/en/ops/logger)
