import { expect, test } from "bun:test";
import {
  createScheduler,
  SCHEDULE_EVENTS,
  ScheduleConfigurationError,
  ScheduleModule,
  Scheduler,
} from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("ScheduleModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(ScheduleModule.forRoot().global).toBe(false);
  expect(ScheduleModule.forRoot({ global: true }).global).toBe(true);
  expect(() => ScheduleModule.forRoot({ global: "yes" as never })).toThrow(
    ScheduleConfigurationError,
  );
  expect(ScheduleModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(ScheduleModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
  expect(() => ScheduleModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) })).toThrow(
    ScheduleConfigurationError,
  );
});

test("Scheduler exposes telemetry kind, deduplicates attached hooks, and unsubscribes on stop", async () => {
  expect(Object.getOwnPropertyDescriptor(Scheduler.prototype, KIND)?.value).toBe("schedule");
  expect(Object.getOwnPropertyDescriptor(Scheduler.prototype, KIND)?.enumerable).toBe(false);

  const scheduler = createScheduler({ autoStart: false, keepAlive: false });
  let runs = 0;
  let unsubCalls = 0;
  const src = { id: "t1" };
  const hook1 = (events: { on(name: string, fn: () => void): () => void }) => {
    const off = events.on(SCHEDULE_EVENTS.ScheduleSucceeded, () => void runs++);
    return () => {
      unsubCalls++;
      off();
    };
  };
  const hook2 = () => {};
  Object.defineProperty(hook1, SOURCE, { value: src, enumerable: false });
  Object.defineProperty(hook2, SOURCE, { value: src, enumerable: false });

  const attach = (scheduler as unknown as Record<PropertyKey, (h: unknown) => void>)[ATTACH]!;
  attach.call(scheduler, hook1);
  attach.call(scheduler, hook2);
  expect(() => attach.call(scheduler, {})).toThrow(ScheduleConfigurationError);

  scheduler.add({ id: "j1", kind: "interval", milliseconds: 60_000, enabled: false }, () => {});
  await scheduler.start();
  await scheduler.trigger("j1");
  expect(runs).toBe(1);

  await scheduler.stop();
  expect(unsubCalls).toBe(1);
});

test("M01: Scheduler.dispose() and stop() share idempotent telemetry cleanup and prevent post-teardown leaks", async () => {
  // 1. Direct dispose() without prior stop() must unsubscribe telemetry exactly once.
  const s1 = createScheduler({ autoStart: false, keepAlive: false });
  let unsub1 = 0;
  const hook1 = (events: { on(name: string, fn: () => void): () => void }) => {
    const off = events.on(SCHEDULE_EVENTS.ScheduleSucceeded, () => {});
    return () => {
      unsub1++;
      off();
    };
  };
  const attach1 = (s1 as unknown as Record<PropertyKey, (h: unknown) => void>)[ATTACH]!;
  attach1.call(s1, hook1);

  await s1.dispose();
  expect(unsub1).toBe(1);
  // Idempotent repeat dispose() / stop() must not double-unsubscribe.
  await s1.dispose();
  await s1.stop();
  expect(unsub1).toBe(1);

  // Attaching after dispose() must not subscribe or leak.
  let lateCalled = 0;
  attach1.call(s1, () => {
    lateCalled++;
    return () => {};
  });
  expect(lateCalled).toBe(0);

  // 2. stop() followed by dispose() must unsubscribe telemetry once (shared idempotent teardown).
  const s2 = createScheduler({ autoStart: false, keepAlive: false });
  let unsub2 = 0;
  const hook2 = (events: { on(name: string, fn: () => void): () => void }) => {
    const off = events.on(SCHEDULE_EVENTS.ScheduleSucceeded, () => {});
    return () => {
      unsub2++;
      off();
    };
  };
  const attach2 = (s2 as unknown as Record<PropertyKey, (h: unknown) => void>)[ATTACH]!;
  attach2.call(s2, hook2);
  await s2.start();
  await s2.stop();
  expect(unsub2).toBe(1);
  await s2.dispose();
  expect(unsub2).toBe(1);
});
