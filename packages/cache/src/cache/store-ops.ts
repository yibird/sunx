import type { Logger } from "@sunxjs/core";
import { isArray, isNumber, isPromiseLike, isString } from "@sunxjs/core/internal";
import type { CacheSerializer, CacheStore, CacheStoreValueWithTtl } from "../contracts.ts";
import { CacheSerializationError, CacheStoreError } from "../errors.ts";
import { namespacePattern } from "../key.ts";
import { MemoryStore } from "../stores/memory-store.ts";
import { normalizeTtl } from "./utils.ts";

export type ReadErrorHandler = (
  operation: "get" | "has" | "getTtl" | "delByPattern",
  store: string,
  cause: unknown,
) => void;

/** 判断本地 L1 是否为未被覆写方法的内置同步 `MemoryStore`（可跳过 Promise 队列链开销）。 */
export function isSyncMemoryStore(local: CacheStore | undefined): boolean {
  return (
    local instanceof MemoryStore &&
    local.set === MemoryStore.prototype.set &&
    local.mset === MemoryStore.prototype.mset &&
    local.del === MemoryStore.prototype.del &&
    local.mdel === MemoryStore.prototype.mdel &&
    local.delByPattern === MemoryStore.prototype.delByPattern &&
    local.clear === MemoryStore.prototype.clear
  );
}

/** 序列化缓存值并强制要求返回字符串。 */
export function serializeValue(
  serializer: CacheSerializer,
  value: unknown,
): string | Promise<string> {
  const validate = (serialized: unknown): string => {
    if (isString(serialized)) return serialized;
    throw new TypeError("Serializer must return a string.");
  };
  const wrapError = (cause: unknown): never => {
    if (cause instanceof CacheSerializationError) throw cause;
    throw new CacheSerializationError("serialize", { cause });
  };
  try {
    const result = serializer.serialize(value);
    return isPromiseLike(result)
      ? Promise.resolve(result).then(validate).catch(wrapError)
      : validate(result);
  } catch (cause) {
    return wrapError(cause);
  }
}

/** 反序列化缓存值；同步序列化器直接同步返回，避免额外 Promise 分配与微任务切换。 */
export function deserializeValue<T>(serializer: CacheSerializer, value: string): T | Promise<T> {
  try {
    const result = serializer.deserialize<T>(value);
    if (isPromiseLike<T>(result)) {
      return Promise.resolve(result).catch((cause) => {
        if (cause instanceof CacheSerializationError) throw cause;
        throw new CacheSerializationError("deserialize", { cause });
      });
    }
    return result;
  } catch (cause) {
    if (cause instanceof CacheSerializationError) throw cause;
    throw new CacheSerializationError("deserialize", { cause });
  }
}

export async function settleBatch<T>(operations: readonly Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(operations);
  return outcomes.map((outcome) => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
}

export async function readStoreKey(
  store: CacheStore,
  label: string,
  key: string,
  onReadError: ReadErrorHandler,
): Promise<string | undefined> {
  try {
    return await store.get(key);
  } catch (cause) {
    onReadError("get", label, cause);
    return undefined;
  }
}

export async function readRemoteWithTtl(
  remote: CacheStore,
  key: string,
  onReadError: ReadErrorHandler,
): Promise<CacheStoreValueWithTtl | undefined> {
  try {
    const entry = await remote.getWithTtl!(key);
    if (entry === undefined) return undefined;
    if (
      typeof entry !== "object" ||
      entry === null ||
      !isString(entry.value) ||
      !isNumber(entry.ttl)
    ) {
      throw new TypeError(
        "Cache store getWithTtl() must return { value: string, ttl: number } or undefined.",
      );
    }
    return entry;
  } catch (cause) {
    onReadError("get", "remote", cause);
    return undefined;
  }
}

export async function readStoreBatchWithTtl(
  store: CacheStore,
  label: string,
  targets: readonly string[],
  onReadError: ReadErrorHandler,
): Promise<readonly (CacheStoreValueWithTtl | undefined)[] | undefined> {
  try {
    const result = await store.mgetWithTtl!(targets);
    if (!isArray(result) || result.length !== targets.length) {
      throw new TypeError(
        "Cache store mgetWithTtl() must return an array matching the requested key count.",
      );
    }
    for (const entry of result) {
      if (entry === undefined) continue;
      if (
        typeof entry !== "object" ||
        entry === null ||
        !isString(entry.value) ||
        !isNumber(entry.ttl)
      ) {
        throw new TypeError(
          "Cache store mgetWithTtl() entries must be { value: string, ttl: number } or undefined.",
        );
      }
    }
    return result;
  } catch (cause) {
    onReadError("get", label, cause);
    return undefined;
  }
}

export async function readStoreBatch(
  store: CacheStore,
  label: string,
  targets: readonly string[],
  onReadError: ReadErrorHandler,
): Promise<readonly (string | undefined)[] | undefined> {
  try {
    const result = await store.mget!(targets);
    if (!isArray(result) || result.length !== targets.length) {
      throw new TypeError(
        "Cache store mget() must return an array matching the requested key count.",
      );
    }
    return result;
  } catch (cause) {
    onReadError("get", label, cause);
    return undefined;
  }
}

export async function readStoreTtl(
  store: CacheStore,
  label: string,
  key: string,
  onReadError: ReadErrorHandler,
): Promise<number> {
  try {
    return normalizeTtl(await store.getTtl(key));
  } catch (cause) {
    onReadError("getTtl", label, cause);
    return 0;
  }
}

export async function clearCacheStore(
  store: CacheStore | undefined,
  namespace: string,
  label: string,
  required: boolean,
  queueLocal: ((operation: () => Promise<void>) => Promise<void>) | undefined,
  logger: Logger,
): Promise<void> {
  if (!store) return;
  const operation = async () => {
    if (namespace === "") await store.clear();
    else await store.delByPattern(namespacePattern(namespace));
  };
  try {
    if (queueLocal) await queueLocal(operation);
    else await operation();
  } catch (cause) {
    if (required) throw new CacheStoreError("clear", label, { cause });
    logger.error(`Cache ${label} clear failed.`, cause, {
      event: "cache.clearFailed",
      store: label,
    });
  }
}
