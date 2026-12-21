import { expect, test } from "bun:test";
import { createEventBus } from "@sunxjs/core";
import { HttpError, type HttpContext } from "@sunxjs/http";
import { QUEUE_EVENTS } from "@sunxjs/queue";
import { SCHEDULE_EVENTS } from "@sunxjs/schedule";
import {
  authTelemetry,
  cacheTelemetry,
  composeTelemetry,
  createOtelTelemetry,
  createPrometheusTelemetry,
  emailTelemetry,
  httpTelemetry,
  idempotencyTelemetry,
  ObservabilityModule,
  queueEventsTelemetry,
  queueTelemetry,
  resilienceTelemetry,
  rpcTelemetry,
  scheduleTelemetry,
  storageTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "../index.ts";

function captureTelemetry() {
  const counters: Array<{ name: string; value: number; attributes?: TelemetryAttributes }> = [];
  const histograms: Array<{ name: string; value: number; attributes?: TelemetryAttributes }> = [];
  const gauges: Array<{ name: string; value: number; attributes?: TelemetryAttributes }> = [];
  const telemetry: Telemetry = {
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
    gauge(name, value, attributes) {
      gauges.push({ name, value, attributes });
    },
  };
  return { telemetry, counters, histograms, gauges };
}

test("PrometheusTelemetry guards negative histograms, enforces maxSeriesPerMetric, tracks droppedSeriesCount, and supports gauge()", () => {
  const prom = createPrometheusTelemetry({ maxSeriesPerMetric: 2, buckets: [10, 50] });

  // 负直方图观测值被忽略
  prom.histogram("req.duration", -5, { route: "/a" });
  expect(prom.render()).toBe("");

  // maxSeriesPerMetric 限制单指标序列数并统计 droppedSeriesCount
  prom.counter("c1", 1, { id: "1" });
  prom.counter("c1", 1, { id: "2" });
  prom.counter("c1", 1, { id: "3" }); // dropped
  expect(prom.droppedSeriesCount).toBe(1);
  // 已有序列仍正常累加
  prom.counter("c1", 4, { id: "1" });
  // 不同指标不受 c1 序列上限影响
  prom.gauge("circuit.state", 0, { policy: "pay" });
  prom.gauge("circuit.state", 2, { policy: "pay" });
  prom.gauge("temp.delta", -3);

  const rendered = prom.render();
  expect(rendered).toContain('c1{id="1"} 5');
  expect(rendered).not.toContain('id="3"');
  expect(rendered).toContain("# TYPE circuit_state gauge");
  expect(rendered).toContain('circuit_state{policy="pay"} 2');
  expect(rendered).toContain("# TYPE temp_delta gauge");
  expect(rendered).toContain("temp_delta -3");

  // 同名类型冲突静默忽略
  prom.counter("circuit.state", 1, { policy: "pay" });
  expect(prom.render()).not.toContain("# TYPE circuit_state counter");

  prom.reset();
  expect(prom.droppedSeriesCount).toBe(0);
  expect(prom.render()).toBe("");
});

test("composeTelemetry, createOtelTelemetry, and ObservabilityModule support gauge()", () => {
  const recorded: string[] = [];
  const otel = createOtelTelemetry({
    meter: {
      createCounter: () => ({ add() {} }),
      createHistogram: () => ({ record() {} }),
      createGauge: (name) => ({
        record(value, attrs) {
          recorded.push(`otel:${name}:${value}:${String(attrs?.policy ?? "")}`);
        },
      }),
    },
  });
  const prom = createPrometheusTelemetry();
  const composed = composeTelemetry(otel, prom);
  composed.gauge?.("resilience.circuit.state", 1, { policy: "api" });
  expect(recorded).toEqual(["otel:resilience.circuit.state:1:api"]);
  expect(prom.render()).toContain('resilience_circuit_state{policy="api"} 1');

  // 仅实现 gauge() 的适配器可通过 ObservabilityModule 校验
  expect(() => ObservabilityModule.forRoot({ gauge() {} })).not.toThrow();
});

test("all telemetry bridges reuse frozen attribute object references for Prometheus WeakMap cache hits", async () => {
  const { telemetry, counters } = captureTelemetry();

  // 1. httpTelemetry (matched route, unmatched route, error/abort)
  const httpMw = httpTelemetry(telemetry);
  const routeObj = { path: "/orders/:id" };
  const matchedCtx = { method: "GET", route: routeObj } as unknown as HttpContext;
  await httpMw.handle(matchedCtx, async () => new Response("ok", { status: 200 }));
  await httpMw.handle(matchedCtx, async () => new Response("ok", { status: 200 }));
  expect(Object.isFrozen(counters[0]!.attributes)).toBe(true);
  expect(counters[0]!.attributes).toBe(counters[1]!.attributes);

  const unmatchedCtx = { method: "POST", route: undefined } as unknown as HttpContext;
  await httpMw.handle(unmatchedCtx, async () => new Response("no", { status: 404 }));
  await httpMw.handle(unmatchedCtx, async () => new Response("no", { status: 404 }));
  expect(counters[2]!.attributes).toBe(counters[3]!.attributes);

  await expect(
    httpMw.handle(matchedCtx, async () => {
      throw new HttpError(500, "err");
    }),
  ).rejects.toThrow();
  await expect(
    httpMw.handle(matchedCtx, async () => {
      throw new HttpError(500, "err");
    }),
  ).rejects.toThrow();
  const httpErrs = counters.filter((c) => c.name === "http.server.errors");
  expect(httpErrs[0]!.attributes).toBe(httpErrs[1]!.attributes);
  expect(Object.isFrozen(httpErrs[0]!.attributes)).toBe(true);

  // 2. cacheTelemetry
  const cacheObs = cacheTelemetry(telemetry, { namespace: "u" });
  cacheObs.onOperation!({ operation: "get", outcome: "hit", durationMs: 1 });
  cacheObs.onOperation!({ operation: "get", outcome: "hit", durationMs: 2 });
  const cacheOps = counters.filter((c) => c.name === "cache.operations");
  expect(cacheOps[0]!.attributes).toBe(cacheOps[1]!.attributes);

  // 3. storageTelemetry
  const storageObs = storageTelemetry(telemetry, { disk: "s3" });
  storageObs.onOperation!({ operation: "get", driver: "s3", outcome: "success", durationMs: 1 });
  storageObs.onOperation!({ operation: "get", driver: "s3", outcome: "success", durationMs: 2 });
  const storageOps = counters.filter((c) => c.name === "storage.operations");
  expect(storageOps[0]!.attributes).toBe(storageOps[1]!.attributes);

  // 4. queueTelemetry & queueEventsTelemetry
  const queueObs = queueTelemetry(telemetry, { driver: "redis" });
  queueObs.record({
    kind: "completed",
    queue: "mail",
    jobName: "send",
    jobId: "j1",
    attempt: 1,
    maxAttempts: 3,
    timestamp: 0,
  });
  queueObs.record({
    kind: "completed",
    queue: "mail",
    jobName: "send",
    jobId: "j2",
    attempt: 1,
    maxAttempts: 3,
    timestamp: 0,
  });
  const queueOps = counters.filter((c) => c.name === "queue.jobs");
  expect(queueOps[0]!.attributes).toBe(queueOps[1]!.attributes);

  const bus = createEventBus();
  const stopQueue = queueEventsTelemetry(bus, telemetry);
  bus.emit(QUEUE_EVENTS.WorkerStarted, { queue: "mail", driver: "memory" });
  bus.emit(QUEUE_EVENTS.WorkerStarted, { queue: "mail", driver: "memory" });
  const workerOps = counters.filter((c) => c.name === "queue.worker.lifecycle");
  expect(workerOps[0]!.attributes).toBe(workerOps[1]!.attributes);
  stopQueue();

  // 5. emailTelemetry
  const emailObs = emailTelemetry(telemetry, { transport: "smtp" });
  emailObs.onOperation!({
    operation: "send",
    transport: "smtp",
    outcome: "success",
    durationMs: 1,
  });
  emailObs.onOperation!({
    operation: "send",
    transport: "smtp",
    outcome: "success",
    durationMs: 2,
  });
  const emailOps = counters.filter((c) => c.name === "email.operations");
  expect(emailOps[0]!.attributes).toBe(emailOps[1]!.attributes);

  // 6. rpcTelemetry
  const rpcObs = rpcTelemetry(telemetry, { system: "connect" });
  rpcObs.onCall!({
    procedure: "orders.get",
    kind: "query",
    protocol: "connect",
    outcome: "success",
    durationMs: 1,
  });
  rpcObs.onCall!({
    procedure: "orders.get",
    kind: "query",
    protocol: "connect",
    outcome: "success",
    durationMs: 2,
  });
  const rpcOps = counters.filter((c) => c.name === "rpc.server.calls");
  expect(rpcOps[0]!.attributes).toBe(rpcOps[1]!.attributes);

  // 7. scheduleTelemetry
  const stopSched = scheduleTelemetry(bus, telemetry);
  bus.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "nightly", durationMs: 5 });
  bus.emit(SCHEDULE_EVENTS.ScheduleSucceeded, { id: "nightly", durationMs: 6 });
  bus.emit(SCHEDULE_EVENTS.SchedulerStarted, {});
  bus.emit(SCHEDULE_EVENTS.SchedulerStarted, {});
  const schedRuns = counters.filter((c) => c.name === "schedule.runs");
  const schedLife = counters.filter((c) => c.name === "scheduler.lifecycle");
  expect(schedRuns[0]!.attributes).toBe(schedRuns[1]!.attributes);
  expect(schedLife[0]!.attributes).toBe(schedLife[1]!.attributes);
  stopSched();
});

test("authTelemetry, idempotencyTelemetry, and resilienceTelemetry strip high-cardinality fields and emit gauges", () => {
  const { telemetry, counters, histograms, gauges } = captureTelemetry();

  // authTelemetry strips sessionId & subjectId/subject
  const authObs = authTelemetry(telemetry);
  authObs.onOperation!({
    operation: "verify",
    outcome: "denied",
    realm: "admin",
    durationMs: 2,
    reason: "expired",
    sessionId: "sess-secret-1",
    subject: "user-42",
    subjectId: "user-42",
  } as never);
  authObs.onOperation!({
    operation: "login",
    outcome: "error",
    realm: "admin",
    durationMs: 5,
    error: new TypeError("boom"),
  });
  expect(counters.some((c) => c.name === "auth.denied")).toBe(true);
  expect(
    counters.some((c) => c.name === "auth.errors" && c.attributes?.["error.type"] === "TypeError"),
  ).toBe(true);
  expect(JSON.stringify(counters)).not.toContain("sess-secret-1");
  expect(JSON.stringify(counters)).not.toContain("user-42");

  // idempotencyTelemetry strips key
  const idemObs = idempotencyTelemetry(telemetry);
  idemObs.onOperation({
    operation: "replay",
    store: "redis",
    key: "idem-secret-key-999",
    durationMs: 1.5,
    replayed: true,
  });
  idemObs.onOperation({
    operation: "store-error",
    store: "redis",
    key: "idem-secret-key-888",
    durationMs: 3,
    error: new RangeError("redis fail"),
  });
  expect(histograms.some((h) => h.name === "idempotency.operation.duration")).toBe(true);
  expect(
    counters.some(
      (c) => c.name === "idempotency.errors" && c.attributes?.["error.type"] === "RangeError",
    ),
  ).toBe(true);
  expect(JSON.stringify(counters)).not.toContain("idem-secret-key");

  // resilienceTelemetry strips key and emits circuit/bulkhead gauges
  const resObs = resilienceTelemetry(telemetry);
  resObs.onObservation({
    policy: "payment-cb",
    kind: "circuit-breaker",
    outcome: "state-change",
    durationMs: 0,
    key: "tenant-secret-123",
    metadata: { from: "closed", to: "open" },
  });
  resObs.onObservation({
    policy: "db-pool",
    kind: "bulkhead",
    outcome: "rejected",
    durationMs: 0,
    key: "ip-10.0.0.1",
    metadata: { active: 4, queued: 10 },
  });
  expect(gauges).toContainEqual({
    name: "resilience.circuit.state",
    value: 2,
    attributes: { "resilience.policy": "payment-cb", "resilience.kind": "circuit-breaker" },
  });
  expect(gauges).toContainEqual({
    name: "resilience.bulkhead.active",
    value: 4,
    attributes: { "resilience.policy": "db-pool", "resilience.kind": "bulkhead" },
  });
  expect(gauges).toContainEqual({
    name: "resilience.bulkhead.queued",
    value: 10,
    attributes: { "resilience.policy": "db-pool", "resilience.kind": "bulkhead" },
  });
  expect(JSON.stringify([...counters, ...gauges])).not.toContain("tenant-secret-123");
  expect(JSON.stringify([...counters, ...gauges])).not.toContain("ip-10.0.0.1");
});
