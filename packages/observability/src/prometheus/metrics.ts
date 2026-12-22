interface CounterMetric {
  readonly kind: "counter";
  readonly series: Map<string, number>;
}

interface GaugeMetric {
  readonly kind: "gauge";
  readonly series: Map<string, number>;
}

export interface HistogramSeries {
  readonly bucketCounts: number[];
  count: number;
  sum: number;
}

export interface HistogramMetric {
  readonly kind: "histogram";
  readonly buckets: readonly number[];
  readonly series: Map<string, HistogramSeries>;
}

export type MetricEntry = CounterMetric | GaugeMetric | HistogramMetric;
