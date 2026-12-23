import type { CacheInvalidationMessage, CacheNotifier, CacheStore } from "../contracts.ts";

/**
 * 第三方 `CacheStore` 契约测试选项。
 * 函数本身不绑定具体测试框架：在任意测试中 `await` 即可，失败时抛出携带用例名的 `Error`。
 * 默认不关闭适配器；需要验证 `close()` 时请显式传入 `close: true`。
 */
export interface CacheStoreContractOptions {
  /** 本次运行的物理 Key 前缀；默认随机生成，避免与共享后端中的真实数据冲突。 */
  readonly prefix?: string;
  /**
   * 是否验证 TTL 写入与过期，或指定验证使用的过期时长（毫秒）；默认 `20`。
   * 传 `false` 跳过 TTL 过期验证（仍须保证无 TTL 时 `getTtl` 返回 `-1`）；传 `true` 使用默认 `20` 毫秒；
   * 传正有限数字（如 `100`）可自定义网络型后端的 TTL 验证时长以减少抖动。
   */
  readonly ttl?: boolean | number;
  /** 是否验证可选 `keys()` 能力；默认在 Store 实现该方法时自动验证。 */
  readonly keys?: boolean;
  /** 是否调用并验证可选 `close()`；默认 `false`。启用时会先清理测试数据再关闭 Store。 */
  readonly close?: boolean;
  /** TTL 测试等待函数；测试中可注入立即返回或推进虚拟时钟的实现。 */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** 第三方 `CacheNotifier` 契约测试选项。 */
export interface CacheNotifierContractOptions {
  /** 消息 `namespace`；默认随机生成合法命名空间（不含 `:`、`*`、`?` 与空白）。 */
  readonly namespace?: string;
  /** 等待消息与重连回调的超时上限（毫秒），默认 `2000`。 */
  readonly timeout?: number;
  /** 提供时验证可选 `onReconnect`：调用该函数应触发已注册的重连回调。 */
  readonly reconnect?: () => void | Promise<void>;
  /** 是否调用并验证可选 `close()`；默认 `false`。 */
  readonly close?: boolean;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function contractError(kind: string, caseName: string, message: string): never {
  throw new Error(`${kind} contract failed [${caseName}]: ${message}`);
}

function assertEqual<T>(kind: string, caseName: string, actual: T, expected: T): void {
  if (!Object.is(actual, expected)) {
    contractError(kind, caseName, `expected ${String(expected)}, received ${String(actual)}`);
  }
}

function assertTrue(kind: string, caseName: string, value: boolean, message: string): void {
  if (!value) contractError(kind, caseName, message);
}

function uniquePrefix(prefix: string | undefined): string {
  return prefix ?? `sunx-contract:${crypto.randomUUID()}:`;
}

/** 验证 `CacheStore` 的读写、TTL 过期、删除、pattern 删除、可选 `keys()` 与 `close()` 契约。 */
export async function verifyCacheStoreContract(
  store: CacheStore,
  options: CacheStoreContractOptions = {},
): Promise<void> {
  const KIND = "CacheStore";
  const prefix = uniquePrefix(options.prefix);
  const sleep = options.sleep ?? defaultSleep;
  const keysEnabled = options.keys ?? typeof store.keys === "function";
  const ttlOption = options.ttl;
  const ttlEnabled = ttlOption !== false;
  let ttl = 20;
  if (typeof ttlOption === "number") {
    if (!Number.isFinite(ttlOption) || ttlOption <= 0) {
      contractError(
        KIND,
        "options.ttl",
        `expected a positive finite number, received ${String(ttlOption)}`,
      );
    }
    ttl = ttlOption;
  } else if (ttlOption !== undefined && typeof ttlOption !== "boolean") {
    contractError(
      KIND,
      "options.ttl",
      `expected a boolean or positive finite number, received ${String(ttlOption)}`,
    );
  }

  let closed = false;
  try {
    const plain = `${prefix}plain`;
    assertEqual(KIND, "get missing", await store.get(plain), undefined);
    assertEqual(KIND, "has missing", await store.has(plain), false);
    assertEqual(KIND, "del missing", await store.del(plain), false);
    assertEqual(KIND, "getTtl missing", await store.getTtl(plain), 0);

    await store.set(plain, "value");
    assertEqual(KIND, "get value", await store.get(plain), "value");
    assertEqual(KIND, "has value", await store.has(plain), true);
    assertEqual(KIND, "getTtl without ttl", await store.getTtl(plain), -1);
    assertEqual(KIND, "del value", await store.del(plain), true);
    assertEqual(KIND, "get after del", await store.get(plain), undefined);
    assertEqual(KIND, "has after del", await store.has(plain), false);

    if (ttlEnabled) {
      const expiring = `${prefix}expiring`;
      await store.set(expiring, "value", { ttl });
      const remaining = await store.getTtl(expiring);
      assertTrue(
        KIND,
        "getTtl with ttl",
        remaining > 0 && remaining <= ttl,
        `expected 0 < ttl <= ${ttl}, received ${remaining}`,
      );
      await sleep(ttl * 3);
      assertEqual(KIND, "expired get", await store.get(expiring), undefined);
      assertEqual(KIND, "expired has", await store.has(expiring), false);
      assertEqual(KIND, "expired getTtl", await store.getTtl(expiring), 0);
    }

    await store.set(`${prefix}a-1`, "1");
    await store.set(`${prefix}a-2`, "2");
    await store.set(`${prefix}b-1`, "3");
    const removed = await store.delByPattern(`${prefix}a-*`);
    assertEqual(KIND, "delByPattern count", removed, 2);
    assertEqual(KIND, "delByPattern a-1", await store.get(`${prefix}a-1`), undefined);
    assertEqual(KIND, "delByPattern a-2", await store.get(`${prefix}a-2`), undefined);
    assertEqual(KIND, "delByPattern keeps b-1", await store.get(`${prefix}b-1`), "3");

    if (keysEnabled) {
      if (typeof store.keys !== "function") {
        contractError(
          KIND,
          "keys availability",
          "keys option is enabled but the Store does not implement keys()",
        );
      }
      const listed = await store.keys(`${prefix}b-*`);
      assertTrue(
        KIND,
        "keys result",
        listed.includes(`${prefix}b-1`),
        `expected keys() to include "${prefix}b-1"`,
      );
    }

    if (options.close) {
      if (typeof store.close !== "function") {
        contractError(
          KIND,
          "close availability",
          "close option is enabled but the Store does not implement close()",
        );
      }
      // 先在 Store 仍处于打开状态时清理残余测试 Key，再调用 close()，避免关闭后清理必然失败。
      await store.delByPattern(`${prefix}*`);
      closed = true;
      await store.close();
    }
  } finally {
    if (!closed) {
      try {
        await store.delByPattern(`${prefix}*`);
      } catch {
        // 清理失败不掩盖原始契约错误；前缀是随机唯一的，残余 Key 不影响其他测试运行。
      }
    }
  }
}

/** 验证 `CacheNotifier` 的订阅、发布、取消订阅、可选重连与 `close()` 契约。 */
export async function verifyCacheNotifierContract(
  notifier: CacheNotifier,
  options: CacheNotifierContractOptions = {},
): Promise<void> {
  const KIND = "CacheNotifier";
  const timeout = options.timeout ?? 2_000;
  // 默认命名空间不含 `:` 等非法字符，符合 Cache namespace 约束。
  const namespace = options.namespace ?? `sunx-contract-${crypto.randomUUID()}`;
  const received: CacheInvalidationMessage[] = [];
  const unsubscribe = await notifier.subscribe((message) => {
    received.push(message);
  });

  const waitFor = async (caseName: string, count: number): Promise<void> => {
    const deadline = Date.now() + timeout;
    while (received.length < count) {
      if (Date.now() >= deadline) {
        contractError(
          KIND,
          caseName,
          `timed out after ${timeout}ms waiting for ${count} message(s), received ${received.length}`,
        );
      }
      await defaultSleep(5);
    }
  };

  const message = (id: string): CacheInvalidationMessage =>
    Object.freeze({
      version: 1,
      id,
      namespace,
      origin: "contract",
      keys: ["user:1"],
      createdAt: Date.now(),
    });

  let unsubscribed = false;
  try {
    const first = message(crypto.randomUUID());
    await notifier.publish(first);
    await waitFor("publish", 1);
    const delivered = received[0]!;
    assertEqual(KIND, "message id", delivered.id, first.id);
    assertEqual(KIND, "message namespace", delivered.namespace, first.namespace);
    assertEqual(KIND, "message keys", JSON.stringify(delivered.keys), JSON.stringify(first.keys));

    await unsubscribe();
    unsubscribed = true;
    await notifier.publish(message(crypto.randomUUID()));
    await defaultSleep(25);
    assertEqual(KIND, "unsubscribe", received.length, 1);

    if (options.reconnect) {
      if (typeof notifier.onReconnect !== "function") {
        contractError(
          KIND,
          "reconnect availability",
          "reconnect option is enabled but the Notifier does not implement onReconnect()",
        );
      }
      let reconnected = 0;
      const off = notifier.onReconnect(() => {
        reconnected++;
      });
      try {
        await options.reconnect();
        const deadline = Date.now() + timeout;
        while (reconnected === 0) {
          if (Date.now() >= deadline) {
            contractError(
              KIND,
              "reconnect",
              `timed out after ${timeout}ms waiting for onReconnect handler`,
            );
          }
          await defaultSleep(5);
        }
      } finally {
        await off();
      }
    }

    if (options.close) {
      if (typeof notifier.close !== "function") {
        contractError(
          KIND,
          "close availability",
          "close option is enabled but the Notifier does not implement close()",
        );
      }
      await notifier.close();
    }
  } finally {
    if (!unsubscribed) {
      try {
        await unsubscribe();
      } catch {
        // 清理取消订阅失败不掩盖原始契约错误。
      }
    }
  }
}
