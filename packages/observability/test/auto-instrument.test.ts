import { expect, test } from "bun:test";
import { Cache, CacheModule } from "../../cache/index.ts";
import { createApp, createEventBus, createToken, defineModule } from "@sunxjs/core";
import { EmailModule, Mailer } from "../../email/index.ts";
import { IdempotencyModule, IdempotencyService } from "../../idempotency/index.ts";
import { QueueManager, QueueModule } from "../../queue/index.ts";
import { ResilienceModule, ResilienceRegistry } from "../../resilience/index.ts";
import { ScheduleModule, Scheduler } from "../../schedule/index.ts";
import { StorageManager, StorageModule } from "../../storage/index.ts";
import {
  authTelemetry,
  cacheTelemetry,
  emailTelemetry,
  httpTelemetry,
  idempotencyTelemetry,
  ObservabilityModule,
  queueTelemetry,
  resilienceTelemetry,
  rpcTelemetry,
  scheduleTelemetry,
  sqlTelemetry,
  storageTelemetry,
  TELEMETRY,
  type Telemetry,
  type TelemetryAttributes,
} from "../index.ts";

const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");

function createRecorder() {
  const counters: Array<{ name: string; value: number; attributes?: TelemetryAttributes }> = [];
  const telemetry: Telemetry = {
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram() {},
    gauge() {},
  };
  return { telemetry, counters };
}

test("all telemetry bridges tag outputs with non-enumerable source symbol", () => {
  const { telemetry } = createRecorder();
  const events = createEventBus();
  const bridges: object[] = [
    httpTelemetry(telemetry),
    rpcTelemetry(telemetry),
    authTelemetry(telemetry),
    sqlTelemetry(telemetry),
    cacheTelemetry(telemetry),
    storageTelemetry(telemetry),
    queueTelemetry(telemetry),
    scheduleTelemetry(events, telemetry),
    emailTelemetry(telemetry),
    idempotencyTelemetry(telemetry),
    resilienceTelemetry(telemetry),
  ];
  for (const bridge of bridges) {
    const desc = Object.getOwnPropertyDescriptor(bridge, TELEMETRY_SOURCE);
    expect(desc?.value).toBe(telemetry);
    expect(desc?.enumerable).toBe(false);
  }
  (bridges[7] as () => void)();
});

test("ObservabilityModule validates global/autoInstrument options and defaults both to true", async () => {
  const { telemetry } = createRecorder();
  const defaultMod = ObservabilityModule.forRoot(telemetry);
  expect(defaultMod.global).toBe(true);

  expect(() => ObservabilityModule.forRoot(telemetry, { global: "bad" as never })).toThrow(
    TypeError,
  );
  expect(() => ObservabilityModule.forRoot(telemetry, { autoInstrument: 123 as never })).toThrow(
    TypeError,
  );
  expect(() =>
    ObservabilityModule.forRootAsync({
      useFactory: () => telemetry,
      autoInstrument: "bad" as never,
    }),
  ).toThrow(TypeError);
  expect(() =>
    ObservabilityModule.forRootAsync({
      useFactory: () => telemetry,
      global: "bad" as never,
    }),
  ).toThrow(TypeError);

  const disabled = ObservabilityModule.forRoot(telemetry, {
    global: false,
    autoInstrument: false,
  });
  expect(disabled.global).toBe(false);
  expect(disabled.providers).toHaveLength(1);
});

test("ObservabilityModule auto-instruments settled singletons, deduplicates by source, skips lazy providers, and ignores unknown/failing attach", async () => {
  const { telemetry, counters } = createRecorder();
  const LAZY_TOKEN = createToken<{ created: true }>("test:lazy-never-init");
  let lazyCreated = false;

  const UNKNOWN = createToken<object>("test:unknown-kind");
  const BROKEN = createToken<object>("test:broken-attach");
  const unknownInstance = {};
  Object.defineProperty(unknownInstance, TELEMETRY_KIND, { value: "unknown-kind" });
  Object.defineProperty(unknownInstance, TELEMETRY_ATTACH, {
    value: () => {
      throw new Error("should not be called");
    },
  });
  const brokenInstance = {};
  Object.defineProperty(brokenInstance, TELEMETRY_KIND, { value: "cache" });
  Object.defineProperty(brokenInstance, TELEMETRY_ATTACH, {
    value: () => {
      throw new Error("attach boom");
    },
  });

  const app = createApp(
    defineModule({
      name: "AutoInstrumentApp",
      imports: [
        ObservabilityModule.forRoot(telemetry),
        CacheModule.forRoot({ observer: cacheTelemetry(telemetry) }),
        StorageModule.forRoot(),
        QueueModule.forRoot({ autoStart: false }),
        ScheduleModule.forRoot({ autoStart: false, keepAlive: false }),
        EmailModule.forRoot(),
        IdempotencyModule.forRoot(),
        ResilienceModule.forRoot({
          policies: {
            pay: (hooks) => ({
              name: "pay",
              kind: "timeout",
              async execute(fn) {
                hooks.observers?.forEach((o) =>
                  o.onObservation({
                    policy: "pay",
                    kind: "timeout",
                    outcome: "success",
                    durationMs: 1,
                  }),
                );
                return fn({ signal: new AbortController().signal, attempt: 1, policyName: "pay" });
              },
            }),
          },
        }),
      ],
      providers: [
        {
          provide: LAZY_TOKEN,
          eager: false,
          useFactory: () => {
            lazyCreated = true;
            return { created: true as const };
          },
        },
        { provide: UNKNOWN, useValue: unknownInstance },
        { provide: BROKEN, useValue: brokenInstance },
      ],
    }),
  );

  await app.init();
  expect(lazyCreated).toBe(false);
  expect(app.get(TELEMETRY)).toBe(telemetry);

  const cache = app.get(Cache);
  await cache.get("missing");
  // Pre-attached cacheTelemetry(telemetry) + autoInstrument must deduplicate to a single count.
  expect(counters.filter((c) => c.name === "cache.operations")).toHaveLength(1);

  const storage = app.get(StorageManager).default;
  await storage.exists("nope.txt");
  expect(counters.filter((c) => c.name === "storage.operations")).toHaveLength(1);

  const queue = app.get(QueueManager);
  await queue.queue("jobs").enqueue("ping", { ok: true });
  expect(counters.filter((c) => c.name === "queue.jobs")).toHaveLength(1);

  const scheduler = app.get(Scheduler);
  scheduler.add({ id: "t1", kind: "interval", milliseconds: 60_000, enabled: false }, () => {});
  await scheduler.start();
  await scheduler.trigger("t1");
  expect(counters.some((c) => c.name === "schedule.runs")).toBe(true);

  const mailer = app.get(Mailer);
  await mailer.send({ from: "a@b.com", to: "c@d.com", subject: "hi", text: "hello" });
  expect(counters.filter((c) => c.name === "email.operations")).toHaveLength(1);

  const idem = app.get(IdempotencyService);
  await idem.execute({ key: "k1" }, () => "ok");
  expect(counters.some((c) => c.name === "idempotency.operations")).toBe(true);

  const resilience = app.get(ResilienceRegistry);
  await resilience.execute("pay", () => "ok");
  expect(counters.filter((c) => c.name === "resilience.operations")).toHaveLength(1);

  await app.close();
});
