import { expect, test } from "bun:test";
import { sqlTelemetry, type Telemetry, type TelemetryAttributes } from "../index.ts";

const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

test("sqlTelemetry emits low-cardinality metrics only and keeps sanitized statement in span db.statement", () => {
  const counters: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const histograms: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const spans: Array<{
    name: string;
    attrs: TelemetryAttributes | undefined;
    endedAttrs: TelemetryAttributes | undefined;
    errors: unknown[];
  }> = [];

  const telemetry: Telemetry = {
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
    startSpan(name, attrs) {
      const record = {
        name,
        attrs,
        endedAttrs: undefined as TelemetryAttributes | undefined,
        errors: [] as unknown[],
      };
      spans.push(record);
      return {
        recordError(err) {
          record.errors.push(err);
        },
        end(endedAttrs) {
          record.endedAttrs = endedAttrs;
        },
      };
    },
  };

  const observer = sqlTelemetry(telemetry);
  expect((observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE]).toBe(telemetry);
  expect(Object.getOwnPropertyDescriptor(observer, TELEMETRY_SOURCE)?.enumerable).toBe(false);

  const err = new Error("unique violation");
  observer.onOperation({
    operation: "query",
    adapter: "postgres",
    outcome: "ok",
    durationMs: 12.5,
    connection: "primary",
    command: "SELECT",
    statement: "SELECT * FROM users WHERE id = ?",
    rowCount: 3,
  });
  observer.onOperation({
    operation: "query",
    adapter: "postgres",
    outcome: "error",
    durationMs: 4.2,
    connection: "primary",
    command: "INSERT",
    statement: "INSERT INTO users (email) VALUES ('?')",
    error: err,
  });

  // Metric labels must never contain statement or rowCount.
  for (const c of counters) {
    expect(c.attributes?.["db.statement"]).toBeUndefined();
    expect(c.attributes?.["statement"]).toBeUndefined();
    expect(c.attributes?.["sql.row_count"]).toBeUndefined();
  }
  for (const h of histograms) {
    expect(h.attributes?.["db.statement"]).toBeUndefined();
    expect(h.attributes?.["statement"]).toBeUndefined();
  }

  expect(counters).toContainEqual({
    name: "sql.operations",
    value: 1,
    attributes: {
      "sql.adapter": "postgres",
      "sql.operation": "query",
      "sql.outcome": "ok",
      "sql.command": "SELECT",
      "sql.connection": "primary",
    },
  });
  expect(counters).toContainEqual({
    name: "sql.errors",
    value: 1,
    attributes: {
      "sql.adapter": "postgres",
      "sql.operation": "query",
      "sql.outcome": "error",
      "sql.command": "INSERT",
      "sql.connection": "primary",
      "error.type": "Error",
    },
  });
  expect(histograms).toContainEqual({
    name: "sql.operation.duration",
    value: 12.5,
    attributes: {
      "sql.adapter": "postgres",
      "sql.operation": "query",
      "sql.outcome": "ok",
      "sql.command": "SELECT",
      "sql.connection": "primary",
    },
  });

  expect(spans).toHaveLength(2);
  expect(spans[0]!.name).toBe("sql.query");
  expect(spans[0]!.attrs?.["db.statement"]).toBe("SELECT * FROM users WHERE id = ?");
  expect(spans[0]!.attrs?.["sql.row_count"]).toBe(3);
  expect(spans[1]!.errors).toEqual([err]);
});

test("sqlTelemetry isolates sync and async telemetry failures", async () => {
  const observer = sqlTelemetry({
    counter() {
      throw new Error("counter boom");
    },
    histogram() {
      return Promise.reject(new Error("hist boom")) as never;
    },
    startSpan() {
      throw new Error("span boom");
    },
  });
  expect(() =>
    observer.onOperation({
      operation: "query",
      adapter: "sqlite",
      outcome: "ok",
      durationMs: 1,
      statement: "SELECT 1",
    }),
  ).not.toThrow();
  await Bun.sleep(5);
});
