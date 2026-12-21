import { expect, test } from "bun:test";
import {
  createResilienceRegistry,
  ResilienceConfigurationError,
  ResilienceModule,
  ResilienceRegistry,
  timeout,
} from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("ResilienceModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(ResilienceModule.forRoot().global).toBe(false);
  expect(ResilienceModule.forRoot({ global: true }).global).toBe(true);
  expect(() => ResilienceModule.forRoot({ global: "yes" as never })).toThrow(
    ResilienceConfigurationError,
  );
  expect(ResilienceModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(ResilienceModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
  expect(() =>
    ResilienceModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) }),
  ).toThrow(ResilienceConfigurationError);
});

test("ResilienceRegistry exposes telemetry kind and propagates dynamically attached observers to pre-registered policies", async () => {
  expect(Object.getOwnPropertyDescriptor(ResilienceRegistry.prototype, KIND)?.value).toBe(
    "resilience",
  );
  expect(Object.getOwnPropertyDescriptor(ResilienceRegistry.prototype, KIND)?.enumerable).toBe(
    false,
  );

  const registry = createResilienceRegistry({
    policies: {
      fast: (hooks) => timeout({ ...hooks, name: "fast", timeoutMs: 50 }),
    },
  });
  let calls = 0;
  const src = { id: "t1" };
  const obs1 = { onObservation: () => void calls++ };
  Object.defineProperty(obs1, SOURCE, { value: src, enumerable: false });
  const obs2 = { onObservation: () => void calls++ };
  Object.defineProperty(obs2, SOURCE, { value: src, enumerable: false });

  const attach = (registry as unknown as Record<PropertyKey, (o: unknown) => void>)[ATTACH]!;
  attach.call(registry, obs1);
  attach.call(registry, obs2);
  expect(() => attach.call(registry, {})).toThrow(ResilienceConfigurationError);

  await registry.execute("fast", () => "ok");
  expect(calls).toBe(1);
  await registry.close();
});
