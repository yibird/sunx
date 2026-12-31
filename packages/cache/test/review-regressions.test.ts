import { expect, test } from "bun:test";
import {
  Cache,
  CacheError,
  CacheSerializationError,
  CacheStoreError,
  createCache,
  MemoryStore,
} from "../index.ts";
import { TestNotifier, TestStore } from "./helpers.ts";

test("getOrSet checks the generation after serialization before set, del and close", async () => {
  for (const mutation of ["set", "del", "close"]) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await using cache = await createCache({
      serializer: {
        async serialize(value) {
          if (value === "old") {
            entered.resolve();
            await release.promise;
          }
          return JSON.stringify(value);
        },
        deserialize: JSON.parse,
      },
    });
    const loading = cache.getOrSet("k", () => "old");
    await entered.promise;
    if (mutation === "set") await cache.set("k", "new");
    else if (mutation === "del") await cache.del("k");
    else await cache.close();
    release.resolve();
    expect(await loading).toBe("old");
    if (mutation !== "close") {
      expect(await cache.get("k")).toBe(mutation === "set" ? "new" : undefined);
    }
  }
});

test("independently started getOrSet tasks reject a dependency cycle", async () => {
  await using cache = await createCache();
  const a = Promise.withResolvers<void>();
  const b = Promise.withResolvers<void>();
  const first = cache.getOrSet("a", async () => {
    a.resolve();
    await b.promise;
    return cache.getOrSet("b", () => 0);
  });
  const second = cache.getOrSet("b", async () => {
    b.resolve();
    await a.promise;
    return cache.getOrSet("a", () => 0);
  });
  const outcomes = await Promise.allSettled([first, second]);
  for (const outcome of outcomes) {
    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") expect(outcome.reason).toBeInstanceOf(CacheError);
  }
  expect(await cache.getOrSet("a", () => 42)).toBe(42);
});

test("close drains the write and publishes before releasing owned resources", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const events: string[] = [];
  const remote = new TestStore();
  remote.set = async (...args) => {
    await remote.inner.set(...args);
    events.push("committed");
    entered.resolve();
    await resume.promise;
  };
  const closeRemote = remote.close.bind(remote);
  remote.close = async () => {
    events.push("remote close");
    await closeRemote();
  };
  const cache = await createCache({
    remote: { store: remote, ownsStore: true },
    consistency: {
      notifier: {
        subscribe: async () => async () => {
          await Promise.resolve();
          await cache.close();
          events.push("unsubscribe");
        },
        publish: async () => {
          events.push("publish");
        },
        close: async () => {
          events.push("notifier close");
        },
      },
      ownsNotifier: true,
    },
  });
  const writing = cache.set("k", "value");
  await entered.promise;
  const closing = cache.close();
  expect(cache.close()).toBe(closing);
  await expect(cache.set("other", "value")).rejects.toBeInstanceOf(CacheError);
  expect(events).toEqual(["committed"]);
  resume.resolve();
  await Promise.all([writing, closing]);
  expect(events).toEqual(["committed", "publish", "unsubscribe", "remote close", "notifier close"]);
});

test("a partially committed fallback batch invalidates peers after pending writes settle", async () => {
  const remote = new TestStore();
  const notifier = new TestNotifier();
  const failure = new Error("disconnected");
  const pending = Promise.withResolvers<void>();
  const invoked = Promise.withResolvers<void>();
  await using writer = await createCache({ remote: { store: remote }, consistency: { notifier } });
  await using peer = await createCache({ remote: { store: remote }, consistency: { notifier } });
  try {
    await writer.set("committed", "old");
    expect(await peer.get("committed")).toBe("old");
    remote.set = async (key, value, options) => {
      if (key === "failed") throw failure;
      invoked.resolve();
      await pending.promise;
      await remote.inner.set(key, value, options);
    };
    const write = writer.mset([
      ["failed", "new"],
      ["committed", "new"],
    ]);
    await invoked.promise;
    expect(await peer.get("committed")).toBe("old");
    pending.resolve();
    await expect(write).rejects.toBeInstanceOf(CacheStoreError);
    expect(await peer.get("committed")).toBe("new");
  } finally {
    await remote.close();
  }
});

test("split L2 reads never promote an expiring old value to an eternal L1 entry", async () => {
  const remote = new TestStore();
  const local = new MemoryStore();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await using cache = await createCache({
    remote: { store: remote },
    local: { store: local, ownsStore: true, defaultTtl: 0 },
    serializer: {
      serialize: JSON.stringify,
      async deserialize<T>(value: string): Promise<T> {
        if (value === '"old"') {
          entered.resolve();
          await release.promise;
        }
        return JSON.parse(value);
      },
    },
  });
  try {
    await remote.set("k", '"old"', { ttl: 30_000 });
    const read = cache.mget(["k"]);
    await entered.promise;
    await remote.set("k", '"new"');
    release.resolve();
    await read;
    expect(await local.has("k")).toBe(false);
    expect(await cache.get("k")).toBe("new");
  } finally {
    await remote.close();
  }
});

test("a failed batch decode cannot release a sibling's backfill guard early", async () => {
  const remote = new MemoryStore();
  const local = new MemoryStore();
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  await using cache = await createCache({
    local: { store: local, ownsStore: true },
    remote: { store: remote, ownsStore: true },
    serializer: {
      serialize: JSON.stringify,
      async deserialize<T>(value: string): Promise<T> {
        if (value === '"old"') {
          blocked.resolve();
          await resume.promise;
        }
        return JSON.parse(value);
      },
    },
  });
  await remote.set("good", '"old"');
  await remote.set("bad", "invalid JSON");
  const read = cache.mget(["good", "bad"]);
  const failure = expect(read).rejects.toBeInstanceOf(CacheSerializationError);
  await blocked.promise;
  await cache.set("good", "new");
  resume.resolve();
  await failure;
  expect(await local.has("good")).toBe(false);
  expect(await cache.get("good")).toBe("new");
});

test("native L1 mget starts independent async decodes together", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const active: string[] = [];
  await using cache = await createCache({
    serializer: {
      serialize: JSON.stringify,
      async deserialize<T>(value: string): Promise<T> {
        active.push(value);
        if (value === "1") await first.promise;
        if (value === "2") second.resolve();
        return JSON.parse(value);
      },
    },
  });
  await cache.mset([
    ["a", 1],
    ["b", 2],
  ]);
  const read = cache.mget(["a", "b"]);
  try {
    await second.promise;
    expect(active).toEqual(["1", "2"]);
  } finally {
    first.resolve();
  }
  expect([...(await read)]).toEqual([
    ["a", 1],
    ["b", 2],
  ]);
});

test("the default constructor requires a serializer for rich types", async () => {
  // @ts-expect-error Date values require a matching serializer.
  await using unsupported = new Cache<Date>();
  await expect(unsupported.set("date", new Date(0))).rejects.toBeInstanceOf(
    CacheSerializationError,
  );
  await using typed = new Cache<Date>({
    serializer: {
      serialize: (date) => date.toISOString(),
      deserialize: <T>(value: string) => new Date(value) as T,
    },
  });
  await typed.set("date", new Date(0));
  expect(await typed.get("date")).toEqual(new Date(0));
});

test("a store can close its cache from inside an active write without a self-wait", async () => {
  const remote = new TestStore();
  await using cache = await createCache({ remote: { store: remote, ownsStore: true } });
  remote.set = async (...args) => {
    await cache.close();
    expect(remote.closeCalled).toBe(false);
    await remote.inner.set(...args);
  };
  await cache.set("k", "value");
  await cache.close();
  expect(remote.closeCalled).toBe(true);
});
