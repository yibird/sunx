import { createLogger, type Logger } from "@sunxjs/core";
import {
  MemoryStore,
  type CacheInvalidationMessage,
  type CacheNotifier,
  type CacheStore,
  type CacheStoreSetOptions,
  type MemoryStoreOptions,
} from "../index.ts";

type StoreMethod =
  | "get"
  | "set"
  | "del"
  | "has"
  | "getTtl"
  | "delByPattern"
  | "keys"
  | "clear"
  | "close";

export class TestStore implements CacheStore {
  readonly inner: MemoryStore;
  readonly calls: Record<StoreMethod, number> = {
    get: 0,
    set: 0,
    del: 0,
    has: 0,
    getTtl: 0,
    delByPattern: 0,
    keys: 0,
    clear: 0,
    close: 0,
  };
  readonly failures = new Map<StoreMethod, Error>();
  closeCalled = false;

  constructor(options: MemoryStoreOptions = {}) {
    this.inner = new MemoryStore(options);
  }

  resetCalls(): void {
    for (const key of Object.keys(this.calls) as StoreMethod[]) this.calls[key] = 0;
  }

  async get(key: string): Promise<string | undefined> {
    this.calls.get++;
    this.#fail("get");
    return this.inner.get(key);
  }
  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> {
    this.calls.set++;
    this.#fail("set");
    await this.inner.set(key, value, options);
  }
  async del(key: string): Promise<boolean> {
    this.calls.del++;
    this.#fail("del");
    return this.inner.del(key);
  }
  async has(key: string): Promise<boolean> {
    this.calls.has++;
    this.#fail("has");
    return this.inner.has(key);
  }
  async getTtl(key: string): Promise<number> {
    this.calls.getTtl++;
    this.#fail("getTtl");
    return this.inner.getTtl(key);
  }
  async delByPattern(pattern: string): Promise<number> {
    this.calls.delByPattern++;
    this.#fail("delByPattern");
    return this.inner.delByPattern(pattern);
  }
  async keys(pattern = "*"): Promise<string[]> {
    this.calls.keys++;
    this.#fail("keys");
    return this.inner.keys(pattern);
  }
  async clear(): Promise<void> {
    this.calls.clear++;
    this.#fail("clear");
    await this.inner.clear();
  }
  async close(): Promise<void> {
    this.calls.close++;
    this.closeCalled = true;
    this.#fail("close");
    await this.inner.close();
  }

  #fail(method: StoreMethod): void {
    const failure = this.failures.get(method);
    if (failure) throw failure;
  }
}

export class TestNotifier implements CacheNotifier {
  readonly subscribers = new Set<(message: CacheInvalidationMessage) => void | Promise<void>>();
  readonly published: CacheInvalidationMessage[] = [];
  publishCalls = 0;
  subscribeCalls = 0;
  unsubscribeCalls = 0;
  failPublish: Error | undefined;
  failSubscribe: Error | undefined;
  failUnsubscribe: Error | undefined;
  failReconnectRegistration: Error | undefined;
  closeCalled = false;
  reconnectHandler: (() => void | Promise<void>) | undefined;

  async publish(message: CacheInvalidationMessage): Promise<void> {
    this.publishCalls++;
    if (this.failPublish) throw this.failPublish;
    this.published.push(message);
    for (const handler of this.subscribers) await handler(message);
  }

  async subscribe(
    handler: (message: CacheInvalidationMessage) => void | Promise<void>,
  ): Promise<() => Promise<void>> {
    this.subscribeCalls++;
    if (this.failSubscribe) throw this.failSubscribe;
    this.subscribers.add(handler);
    return async () => {
      this.unsubscribeCalls++;
      if (this.failUnsubscribe) throw this.failUnsubscribe;
      this.subscribers.delete(handler);
    };
  }

  onReconnect(handler: () => void | Promise<void>): () => void {
    if (this.failReconnectRegistration) throw this.failReconnectRegistration;
    this.reconnectHandler = handler;
    return () => {
      this.reconnectHandler = undefined;
    };
  }

  async triggerReconnect(): Promise<void> {
    await this.reconnectHandler?.();
  }

  async close(): Promise<void> {
    this.closeCalled = true;
  }
}

export interface CapturedLog {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly error?: unknown;
}

export function captureLogger(): { logger: Logger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const logger = createLogger({
    level: "debug",
    console: {
      debug(message, ...rest) {
        logs.push({ level: "debug", message, error: rest[0] });
      },
      info(message, ...rest) {
        logs.push({ level: "info", message, error: rest[0] });
      },
      warn(message, ...rest) {
        logs.push({ level: "warn", message, error: rest[0] });
      },
      error(message, ...rest) {
        logs.push({ level: "error", message, error: rest[0] });
      },
    },
  });
  return { logger, logs };
}
