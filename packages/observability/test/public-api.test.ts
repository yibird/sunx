import { expect, test } from "bun:test";
import pkg from "../package.json";
import * as observability from "../index.ts";
import * as authSubpath from "../src/auth.ts";
import * as cacheSubpath from "../src/cache.ts";
import * as emailSubpath from "../src/email.ts";
import * as httpSubpath from "../src/http.ts";
import * as idempotencySubpath from "../src/idempotency.ts";
import * as otelSubpath from "../src/otel/index.ts";
import * as prometheusSubpath from "../src/prometheus/index.ts";
import * as queueSubpath from "../src/queue/index.ts";
import * as resilienceSubpath from "../src/resilience.ts";
import * as rpcSubpath from "../src/rpc.ts";
import * as scheduleSubpath from "../src/schedule.ts";
import * as sqlSubpath from "../src/sql.ts";
import * as storageSubpath from "../src/storage.ts";

const ROOT_RUNTIME_EXPORTS = [
  "DEFAULT_PROMETHEUS_BUCKETS",
  "ObservabilityModule",
  "PROMETHEUS_CONTENT_TYPE",
  "TELEMETRY",
  "authTelemetry",
  "cacheTelemetry",
  "composeTelemetry",
  "createOtelLogContextProvider",
  "createOtelTelemetry",
  "createPrometheusTelemetry",
  "emailTelemetry",
  "httpTelemetry",
  "idempotencyTelemetry",
  "queueEventsTelemetry",
  "queueTelemetry",
  "resilienceTelemetry",
  "rpcTelemetry",
  "safeTelemetry",
  "scheduleTelemetry",
  "sqlTelemetry",
  "storageTelemetry",
].sort();

test("@sunxjs/observability root runtime public API is fixed", () => {
  expect(Object.keys(observability).sort()).toEqual(ROOT_RUNTIME_EXPORTS);
  expect((observability as Record<string, unknown>).default).toBeUndefined();
});

test("@sunxjs/observability subpath runtime public APIs and package exports are fixed", () => {
  expect(pkg.exports).toEqual({
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./http": { types: "./dist/src/http.d.ts", default: "./dist/src/http.js" },
    "./cache": { types: "./dist/src/cache.d.ts", default: "./dist/src/cache.js" },
    "./schedule": { types: "./dist/src/schedule.d.ts", default: "./dist/src/schedule.js" },
    "./storage": { types: "./dist/src/storage.d.ts", default: "./dist/src/storage.js" },
    "./queue": { types: "./dist/src/queue/index.d.ts", default: "./dist/src/queue/index.js" },
    "./email": { types: "./dist/src/email.d.ts", default: "./dist/src/email.js" },
    "./rpc": { types: "./dist/src/rpc.d.ts", default: "./dist/src/rpc.js" },
    "./sql": { types: "./dist/src/sql.d.ts", default: "./dist/src/sql.js" },
    "./auth": { types: "./dist/src/auth.d.ts", default: "./dist/src/auth.js" },
    "./idempotency": { types: "./dist/src/idempotency.d.ts", default: "./dist/src/idempotency.js" },
    "./resilience": { types: "./dist/src/resilience.d.ts", default: "./dist/src/resilience.js" },
    "./otel": { types: "./dist/src/otel/index.d.ts", default: "./dist/src/otel/index.js" },
    "./prometheus": {
      types: "./dist/src/prometheus/index.d.ts",
      default: "./dist/src/prometheus/index.js",
    },
  });
  expect(Object.keys(httpSubpath).sort()).toEqual(["httpTelemetry"]);
  expect(Object.keys(cacheSubpath).sort()).toEqual(["cacheTelemetry"]);
  expect(Object.keys(scheduleSubpath).sort()).toEqual(["scheduleTelemetry"]);
  expect(Object.keys(storageSubpath).sort()).toEqual(["storageTelemetry"]);
  expect(Object.keys(queueSubpath).sort()).toEqual(["queueEventsTelemetry", "queueTelemetry"]);
  expect(Object.keys(emailSubpath).sort()).toEqual(["emailTelemetry"]);
  expect(Object.keys(rpcSubpath).sort()).toEqual(["rpcTelemetry"]);
  expect(Object.keys(sqlSubpath).sort()).toEqual(["sqlTelemetry"]);
  expect(Object.keys(authSubpath).sort()).toEqual(["authTelemetry"]);
  expect(Object.keys(idempotencySubpath).sort()).toEqual(["idempotencyTelemetry"]);
  expect(Object.keys(resilienceSubpath).sort()).toEqual(["resilienceTelemetry"]);
  expect(Object.keys(otelSubpath).sort()).toEqual([
    "createOtelLogContextProvider",
    "createOtelTelemetry",
  ]);
  expect(Object.keys(prometheusSubpath).sort()).toEqual([
    "DEFAULT_PROMETHEUS_BUCKETS",
    "PROMETHEUS_CONTENT_TYPE",
    "createPrometheusTelemetry",
  ]);

  expect(httpSubpath.httpTelemetry).toBe(observability.httpTelemetry);
  expect(cacheSubpath.cacheTelemetry).toBe(observability.cacheTelemetry);
  expect(scheduleSubpath.scheduleTelemetry).toBe(observability.scheduleTelemetry);
  expect(storageSubpath.storageTelemetry).toBe(observability.storageTelemetry);
  expect(queueSubpath.queueTelemetry).toBe(observability.queueTelemetry);
  expect(queueSubpath.queueEventsTelemetry).toBe(observability.queueEventsTelemetry);
  expect(emailSubpath.emailTelemetry).toBe(observability.emailTelemetry);
  expect(rpcSubpath.rpcTelemetry).toBe(observability.rpcTelemetry);
  expect(sqlSubpath.sqlTelemetry).toBe(observability.sqlTelemetry);
  expect(authSubpath.authTelemetry).toBe(observability.authTelemetry);
  expect(idempotencySubpath.idempotencyTelemetry).toBe(observability.idempotencyTelemetry);
  expect(resilienceSubpath.resilienceTelemetry).toBe(observability.resilienceTelemetry);
});

test("safeTelemetry returns sync values and isolates sync throws and async rejections", async () => {
  expect(observability.safeTelemetry(() => 42)).toBe(42);
  expect(
    observability.safeTelemetry(() => {
      throw new Error("sync boom");
    }),
  ).toBeUndefined();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // 返回原生 rejected Promise
    observability.safeTelemetry(() => Promise.reject(new Error("async boom")));
    // 返回自定义 rejected Thenable
    observability.safeTelemetry(() => ({
      then(_resolve?: unknown, reject?: (reason: unknown) => void) {
        reject?.(new Error("thenable boom"));
      },
    }));
    // 返回异步函数（函数本身带 then 属性的极端场景）
    const fnWithThen = Object.assign(() => {}, {
      then(_resolve?: unknown, reject?: (reason: unknown) => void) {
        reject?.(new Error("callable thenable boom"));
      },
    });
    observability.safeTelemetry(() => fnWithThen);
    // `.then` getter 同步抛错时也被安全隔离
    observability.safeTelemetry(() =>
      Object.defineProperty({}, "then", {
        get() {
          throw new Error("getter boom");
        },
      }),
    );

    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("composeTelemetry fans out metrics/spans with isolation and ObservabilityModule exports TELEMETRY", async () => {
  const events: string[] = [];
  const sinkA: observability.Telemetry = {
    counter(name, value) {
      events.push(`a:c:${name}:${value ?? 1}`);
    },
    histogram(name, value) {
      events.push(`a:h:${name}:${value}`);
    },
    startSpan(name) {
      events.push(`a:start:${name}`);
      return {
        end() {
          events.push(`a:end:${name}`);
        },
      };
    },
  };
  const sinkB: observability.Telemetry = {
    counter() {
      throw new Error("boom");
    },
    histogram(name, value) {
      events.push(`b:h:${name}:${value}`);
    },
    startSpan(name) {
      events.push(`b:start:${name}`);
      return {
        end() {
          events.push(`b:end:${name}`);
        },
      };
    },
  };
  const composed = observability.composeTelemetry(sinkA, undefined, sinkB);
  composed.counter?.("hits", 2);
  composed.histogram?.("latency", 12);
  const span = composed.startSpan?.("op");
  span?.end();
  expect(events).toEqual([
    "a:c:hits:2",
    "a:h:latency:12",
    "b:h:latency:12",
    "a:start:op",
    "b:start:op",
    "a:end:op",
    "b:end:op",
  ]);

  expect(() => observability.ObservabilityModule.forRoot({})).toThrow(/at least one method/);
  // @ts-expect-error forRoot expects the adapter itself, not an options object
  expect(() => observability.ObservabilityModule.forRoot({ telemetry: composed })).toThrow(
    /directly/,
  );
  const { createApp, defineModule } = await import("@sunxjs/core");
  const invalid = createApp({
    imports: [observability.ObservabilityModule.forRootAsync({ useFactory: () => ({}) })],
  });
  try {
    await expect(invalid.init()).rejects.toThrow(/Telemetry adapter/);
  } finally {
    await invalid.close();
  }
  const app = createApp(
    defineModule({
      name: "ObsApp",
      imports: [observability.ObservabilityModule.forRoot(composed)],
    }),
  );
  await app.init();
  expect(app.get(observability.TELEMETRY)).toBe(composed);
  await app.close();
});

test("@sunxjs/observability has zero static runtime imports of optional peerDependencies", async () => {
  const { join } = await import("node:path");
  const pkgRoot = join(import.meta.dir, "..");
  const optionalPeers = Object.entries(pkg.peerDependenciesMeta ?? {})
    .filter(([, meta]) => (meta as { optional?: boolean })?.optional === true)
    .map(([name]) => name);
  expect(optionalPeers.length).toBeGreaterThan(0);

  const files = ["index.ts"];
  for await (const rel of new Bun.Glob("src/**/*.ts").scan(pkgRoot)) {
    files.push(rel);
  }
  const violations: string[] = [];
  for (const rel of files) {
    const code = await Bun.file(join(pkgRoot, rel)).text();
    for (const peer of optionalPeers) {
      const escaped = peer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `^\\s*(?:import|export)\\s+(?!type\\b)[^;]*?from\\s+["']${escaped}(?:/[^"']*)?["']`,
        "gm",
      );
      if (re.test(code)) {
        violations.push(`${rel} -> ${peer}`);
      }
    }
  }
  expect(violations).toEqual([]);
});
