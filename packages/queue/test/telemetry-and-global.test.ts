import { expect, test } from "bun:test";
import {
  createQueueManager,
  QueueConfigurationError,
  QueueManager,
  QueueModule,
} from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("QueueModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(QueueModule.forRoot().global).toBe(false);
  expect(QueueModule.forRoot({ global: true }).global).toBe(true);
  expect(() => QueueModule.forRoot({ global: "yes" as never })).toThrow(QueueConfigurationError);
  expect(QueueModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(QueueModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
  expect(() => QueueModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) })).toThrow(
    QueueConfigurationError,
  );
});

test("QueueManager exposes telemetry kind and deduplicates dynamically attached observers", async () => {
  expect(Object.getOwnPropertyDescriptor(QueueManager.prototype, KIND)?.value).toBe("queue");
  expect(Object.getOwnPropertyDescriptor(QueueManager.prototype, KIND)?.enumerable).toBe(false);

  const manager = createQueueManager();
  let calls = 0;
  const src = { id: "t1" };
  const obs1 = { record: () => void calls++ };
  Object.defineProperty(obs1, SOURCE, { value: src, enumerable: false });
  const obs2 = { record: () => void calls++ };
  Object.defineProperty(obs2, SOURCE, { value: src, enumerable: false });

  const attach = (manager as unknown as Record<PropertyKey, (o: unknown) => void>)[ATTACH]!;
  attach.call(manager, obs1);
  attach.call(manager, obs2);
  expect(() => attach.call(manager, {})).toThrow(QueueConfigurationError);

  await manager.queue("demo").enqueue("job", { ok: true });
  expect(calls).toBe(1);
  await manager.close();
});
