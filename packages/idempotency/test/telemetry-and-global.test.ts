import { expect, test } from "bun:test";
import {
  createIdempotencyService,
  IdempotencyConfigurationError,
  IdempotencyModule,
  IdempotencyService,
} from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("IdempotencyModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(IdempotencyModule.forRoot().global).toBe(false);
  expect(IdempotencyModule.forRoot({ global: true }).global).toBe(true);
  expect(() => IdempotencyModule.forRoot({ global: "yes" as never })).toThrow(
    IdempotencyConfigurationError,
  );
  expect(IdempotencyModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(IdempotencyModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(
    true,
  );
  expect(() =>
    IdempotencyModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) }),
  ).toThrow(IdempotencyConfigurationError);
});

test("IdempotencyService exposes telemetry kind and deduplicates dynamically attached observers", async () => {
  expect(Object.getOwnPropertyDescriptor(IdempotencyService.prototype, KIND)?.value).toBe(
    "idempotency",
  );
  expect(Object.getOwnPropertyDescriptor(IdempotencyService.prototype, KIND)?.enumerable).toBe(
    false,
  );

  const svc = createIdempotencyService();
  let calls = 0;
  const src = { id: "t1" };
  const obs1 = { onOperation: () => void calls++ };
  Object.defineProperty(obs1, SOURCE, { value: src, enumerable: false });
  const obs2 = { onOperation: () => void calls++ };
  Object.defineProperty(obs2, SOURCE, { value: src, enumerable: false });

  const attach = (svc as unknown as Record<PropertyKey, (o: unknown) => void>)[ATTACH]!;
  attach.call(svc, obs1);
  attach.call(svc, obs2);
  expect(() => attach.call(svc, {})).toThrow(IdempotencyConfigurationError);

  await svc.execute({ key: "k1" }, () => "ok");
  expect(calls).toBeGreaterThanOrEqual(1);
  const firstRunCalls = calls;
  // Duplicate source must never fire twice per operation.
  await svc.execute({ key: "k2" }, () => "ok");
  expect(calls - firstRunCalls).toBe(firstRunCalls);
  await svc.close();
});
