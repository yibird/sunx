import { expect, test } from "bun:test";
import { Cache, CacheConfigurationError, CacheModule, createCache } from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("CacheModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(CacheModule.forRoot().global).toBe(false);
  expect(CacheModule.forRoot({ global: true }).global).toBe(true);
  expect(() => CacheModule.forRoot({ global: "yes" as never })).toThrow(CacheConfigurationError);
  expect(CacheModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(CacheModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
  expect(() => CacheModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) })).toThrow(
    CacheConfigurationError,
  );
});

test("Cache exposes non-enumerable telemetry kind and deduplicates dynamically attached observers", async () => {
  const cache = await createCache();
  expect(Object.getOwnPropertyDescriptor(Cache.prototype, KIND)?.value).toBe("cache");
  expect(Object.getOwnPropertyDescriptor(Cache.prototype, KIND)?.enumerable).toBe(false);

  let calls = 0;
  const src = { id: "t1" };
  const obs1 = { onOperation: () => void calls++ };
  Object.defineProperty(obs1, SOURCE, { value: src, enumerable: false });
  const obs2 = { onOperation: () => void calls++ };
  Object.defineProperty(obs2, SOURCE, { value: src, enumerable: false });

  const attach = (cache as unknown as Record<PropertyKey, (o: unknown) => void>)[ATTACH]!;
  attach.call(cache, obs1);
  attach.call(cache, obs2);
  const untagged = { onOperation: () => void calls++ };
  attach.call(cache, untagged);
  attach.call(cache, untagged);
  expect(() => attach.call(cache, {})).toThrow(CacheConfigurationError);

  await cache.get("k");
  expect(calls).toBe(2);
  await cache.close();
});
