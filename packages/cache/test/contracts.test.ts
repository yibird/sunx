import { expect, test } from "bun:test";
import {
  MemoryStore,
  type CacheInvalidationMessage,
  type CacheNotifier,
  type CacheStore,
} from "../index.ts";
import { verifyCacheNotifierContract, verifyCacheStoreContract } from "../src/testing/contracts.ts";

class MemoryNotifier implements CacheNotifier {
  readonly #handlers = new Set<(message: CacheInvalidationMessage) => void | Promise<void>>();
  readonly #reconnectHandlers = new Set<() => void | Promise<void>>();

  async publish(message: CacheInvalidationMessage): Promise<void> {
    for (const handler of this.#handlers) await handler(message);
  }

  async subscribe(
    handler: (message: CacheInvalidationMessage) => void | Promise<void>,
  ): Promise<() => void> {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  onReconnect(handler: () => void | Promise<void>): () => void {
    this.#reconnectHandlers.add(handler);
    return () => {
      this.#reconnectHandlers.delete(handler);
    };
  }

  reconnect(): void {
    for (const handler of this.#reconnectHandlers) void handler();
  }

  async close(): Promise<void> {
    this.#handlers.clear();
    this.#reconnectHandlers.clear();
  }
}

test("the store contract passes for MemoryStore, including TTL and optional keys", async () => {
  const store = new MemoryStore();
  await verifyCacheStoreContract(store, { close: true });
});

test("the store contract reports the first failing case", async () => {
  const broken: CacheStore = {
    get: async () => undefined,
    set: async () => {},
    del: async () => false,
    has: async () => false,
    getTtl: async () => 0,
    delByPattern: async () => 0,
    clear: async () => {},
  };
  await expect(verifyCacheStoreContract(broken, { ttl: false })).rejects.toThrow(
    "CacheStore contract failed [get value]",
  );
});

test("the notifier contract verifies publish, unsubscribe and reconnect", async () => {
  const notifier = new MemoryNotifier();
  await verifyCacheNotifierContract(notifier, {
    reconnect: () => notifier.reconnect(),
    close: true,
    timeoutMs: 100,
  });
});

test("the notifier contract times out when messages are never delivered", async () => {
  const silent: CacheNotifier = {
    publish: async () => {},
    subscribe: async () => () => {},
  };
  await expect(verifyCacheNotifierContract(silent, { timeoutMs: 20 })).rejects.toThrow(
    "CacheNotifier contract failed [publish]",
  );
});

test("the store contract cleans up keys before closing and supports configurable ttlMs", async () => {
  const events: string[] = [];
  const inner = new MemoryStore();
  let closed = false;
  const store: CacheStore = {
    get: (key) => inner.get(key),
    set: (key, value, options) => inner.set(key, value, options),
    del: (key) => inner.del(key),
    has: (key) => inner.has(key),
    getTtl: (key) => inner.getTtl(key),
    delByPattern: async (pattern) => {
      if (closed) throw new Error("cannot clean after close");
      events.push(`delByPattern:${pattern}`);
      return inner.delByPattern(pattern);
    },
    keys: (pattern) => inner.keys(pattern),
    clear: () => inner.clear(),
    close: async () => {
      events.push("close");
      closed = true;
      await inner.close();
    },
  };

  await verifyCacheStoreContract(store, { ttlMs: 10, close: true });
  expect(closed).toBe(true);
  expect(events.at(-1)).toBe("close");
  expect(events.at(-2)?.startsWith("delByPattern:")).toBe(true);

  await expect(verifyCacheStoreContract(new MemoryStore(), { ttlMs: 0 })).rejects.toThrow(
    "CacheStore contract failed [options.ttlMs]",
  );
});

test("the notifier contract uses a valid default namespace without ':'", async () => {
  const observedNamespaces: string[] = [];
  const notifier = new MemoryNotifier();
  const originalPublish = notifier.publish.bind(notifier);
  notifier.publish = async (message) => {
    observedNamespaces.push(message.namespace);
    await originalPublish(message);
  };

  await verifyCacheNotifierContract(notifier, { timeoutMs: 100 });
  expect(observedNamespaces.length).toBeGreaterThan(0);
  for (const ns of observedNamespaces) {
    expect(ns).not.toContain(":");
    expect(ns).not.toContain("*");
    expect(ns).not.toContain("?");
  }
});
