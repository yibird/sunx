import { expect, test } from "bun:test";
import { CacheConfigurationError, createCache, MemoryStore, type CacheOptions } from "../index.ts";

const validStore = () => new MemoryStore();

test("invalid cache configurations fail closed at creation", async () => {
  const invalid: readonly CacheOptions[] = [
    null as never,
    [] as never,
    "invalid" as never,
    { namespace: "bad:ns" },
    { namespace: "has space" },
    { namespace: "wild*card" },
    { namespace: "wild?card" },
    { namespace: null as never },
    { namespace: 123 as never },
    { defaultTtl: -1 },
    { defaultTtl: Number.NaN },
    { defaultTtl: Number.MAX_VALUE },
    { ttl: 10 } as never,
    { local: null as never },
    { remote: "bad" as never },
    { consistency: [] as never },
    { singleflight: false as never },
    { failures: "miss" as never },
    { local: { enabled: "false" as never } },
    { remote: { enabled: 1 as never } },
    { singleflight: { enabled: "false" as never } },
    { maxKeyLength: 0 },
    { serializer: {} as never },
    { serializer: null as never },
    { local: { enabled: false } },
    { local: { enabled: false, store: validStore() } },
    { local: { enabled: false, defaultTtl: 10 } },
    { local: { store: validStore(), maxEntries: 100 } },
    { local: { store: validStore(), sweepInterval: 10 } },
    { local: { ownsStore: true } },
    { local: { store: validStore(), ownsStore: "yes" as never } },
    { local: { enabled: false, ownsStore: true }, remote: { store: validStore() } },
    { local: { store: {} as never } },
    { local: { store: null as never } },
    { local: { maxEntries: 0 } },
    { local: { sweepInterval: -1 } },
    { local: { sweepInterval: 2_147_483_648 } },
    { local: { sweepInterval: Number.POSITIVE_INFINITY } },
    { local: { defaultTtl: 10 }, consistency: { localTtl: 20 } },
    { local: { enabled: false }, remote: { store: validStore() }, consistency: { localTtl: 10 } },
    { remote: { enabled: true } },
    { remote: { enabled: true, store: null as never } },
    { remote: { enabled: false, store: validStore() } },
    { remote: { enabled: false, ownsStore: true } },
    { remote: { store: validStore(), ownsStore: 1 as never } },
    { local: { enabled: false }, remote: { enabled: false } },
    { consistency: { notifier: {} as never } },
    {
      consistency: {
        notifier: {
          publish: async () => {},
          subscribe: async () => () => {},
          onReconnect: "bad" as never,
        },
      },
    },
    { consistency: { ownsNotifier: true } },
    {
      consistency: {
        notifier: { publish: async () => {}, subscribe: async () => () => {} },
        ownsNotifier: "yes" as never,
      },
    },
    { consistency: { onReconnect: "ignore" as never } },
    { observer: null as never },
    { observer: [] as never },
    { observer: { onOperation: "bad" as never } },
    { observers: "bad" as never },
    { observers: [null as never] },
    { observers: [[] as never] },
    { observers: [{ onOperation: 123 as never }] },
    { failures: { onReadError: "ignore" as never } },
    { failures: { onWriteError: "log" as never } },
    { failures: { onNotifyError: "maybe" as never } },
    { local: { ttl: 1000 } as never },
    { remote: { store: validStore(), ttl: 1000 } as never },
  ];

  for (const options of invalid) {
    await expect(createCache(options)).rejects.toBeInstanceOf(CacheConfigurationError);
  }
});

test("matching L1 TTL aliases, onReconnect clear-local, and remote-only valid configurations are accepted", async () => {
  const local = await createCache({
    local: { defaultTtl: 10 },
    consistency: { localTtl: 10, onReconnect: "clear-local" },
  });
  await local.close();

  const remote = await createCache({ local: { enabled: false }, remote: { store: validStore() } });
  await remote.set("key", 1);
  expect(await remote.get("key")).toBe(1);
  await remote.close();
});
