import type { CacheSetOptions, CacheStore, CacheStoreSetEntry } from "../contracts.ts";
import { CacheConfigurationError, CacheStoreError } from "../errors.ts";
import { assertCachePattern, matchGlob, physicalPattern } from "../key.ts";
import { MemoryStore } from "../stores/memory-store.ts";
import type { CacheStoreContext } from "./store-context.ts";
import { publishInvalidation, publishKeyInvalidations } from "./invalidation.ts";
import { clearCacheStore, serializeValue, settleBatch } from "./store-ops.ts";
import { isArray, isFunc, isMap, isString } from "@sunxjs/core/internal";

import type { KeyToken } from "./utils.ts";

/** 统一处理本地失效、远端变更与跨实例通知的执行顺序。 */
export class CacheWriter {
  constructor(private readonly host: CacheStoreContext) {}

  async setValue<T>(
    key: string,
    value: T,
    options?: CacheSetOptions,
    writeback?: KeyToken,
  ): Promise<void> {
    this.host.assertOpen();
    const target = this.host.physicalKey(key);
    const ttl = this.host.resolveTtl(options);
    // 在进入变更代际前先完成值校验与序列化，避免非法写入误递增代际或摘除 singleflight。
    if (value === undefined) throw new CacheConfigurationError("Cache values cannot be undefined.");
    const encoded = serializeValue(this.host.serializer, value);
    const serialized = typeof encoded === "string" ? encoded : await encoded;
    if (writeback) {
      if (this.host.isClosed() || !this.host.guard.isFresh(writeback)) return;
    } else {
      this.host.assertOpen();
    }

    await this.host.guard.withKeyMutation(
      target,
      async () => {
        if (!this.host.remote) {
          try {
            await this.host.queueLocal(() => this.host.local!.set(target, serialized, { ttl }));
          } catch (cause) {
            throw new CacheStoreError("set", "local", { cause });
          }
          await publishInvalidation(this.host, { keys: [key] });
          return;
        }

        if (this.host.local) await this.#invalidateLocal(target);
        try {
          await this.host.remote.set(target, serialized, { ttl });
        } catch (cause) {
          throw new CacheStoreError("set", "remote", { cause });
        }
        await publishInvalidation(this.host, { keys: [key] });
      },
      writeback === undefined,
    );
  }

  async msetValue<T>(
    entries: readonly (readonly [string, T])[] | ReadonlyMap<string, T>,
    options?: CacheSetOptions,
  ): Promise<void> {
    this.host.assertOpen();
    const ttl = this.host.resolveTtl(options);
    if (!isMap(entries) && !isArray(entries)) {
      throw new CacheConfigurationError(
        "Cache mset entries must be a Map or an array of [key, value] pairs.",
      );
    }

    const deduped = new Map<
      string,
      { readonly key: string; readonly target: string; readonly value: T }
    >();
    if (isMap(entries)) {
      for (const [key, value] of entries) {
        const target = this.host.physicalKey(key);
        if (value === undefined)
          throw new CacheConfigurationError("Cache values cannot be undefined.");
        deduped.set(key, { key, target, value });
      }
    } else {
      for (const entry of entries) {
        if (!isArray(entry) || entry.length < 2) {
          throw new CacheConfigurationError("Each Cache mset entry must be a [key, value] pair.");
        }
        const [key, value] = entry;
        const target = this.host.physicalKey(key);
        if (value === undefined)
          throw new CacheConfigurationError("Cache values cannot be undefined.");
        deduped.set(key, { key, target, value });
      }
    }
    if (deduped.size === 0) return;

    const items = [...deduped.values()];
    const serializedValues = new Array<string>(items.length);
    const pending: Promise<void>[] = [];
    try {
      for (const [index, item] of items.entries()) {
        const encoded = serializeValue(this.host.serializer, item.value);
        if (typeof encoded === "string") serializedValues[index] = encoded;
        else
          pending.push(
            encoded.then((value) => {
              serializedValues[index] = value;
            }),
          );
      }
    } catch (error) {
      void Promise.allSettled(pending);
      throw error;
    }
    if (pending.length > 0) await Promise.all(pending);
    this.host.assertOpen();

    const targets = items.map((item) => item.target);
    const logicalKeys = items.map((item) => item.key);
    const toBatchEntries = (): CacheStoreSetEntry[] =>
      items.map((item, i) => ({ key: item.target, value: serializedValues[i]!, ttl }));

    await this.host.guard.withKeyMutations(targets, async () => {
      if (!this.host.remote) {
        try {
          await this.host.queueLocal(async () => {
            if (isFunc(this.host.local!.mset)) {
              await this.host.local!.mset(toBatchEntries());
              return;
            }
            for (let i = 0; i < items.length; i++) {
              await this.host.local!.set(items[i]!.target, serializedValues[i]!, { ttl });
            }
          });
        } catch (cause) {
          throw new CacheStoreError("set", "local", { cause });
        }
        await publishKeyInvalidations(this.host, logicalKeys);
        return;
      }

      if (this.host.local) await this.#invalidateLocalKeys(targets);
      try {
        if (isFunc(this.host.remote.mset)) {
          await this.host.remote.mset(toBatchEntries());
        } else {
          await settleBatch(
            items.map(async (item, i) =>
              this.host.remote!.set(item.target, serializedValues[i]!, { ttl }),
            ),
          );
        }
      } catch (cause) {
        await this.#publishAfterFailedBatch(logicalKeys);
        throw new CacheStoreError("set", "remote", { cause });
      }
      await publishKeyInvalidations(this.host, logicalKeys);
    });
  }

  async delValue(key: string): Promise<boolean> {
    this.host.assertOpen();
    const target = this.host.physicalKey(key);
    return this.host.guard.withKeyMutation(target, async () => {
      let localDeleted = false;

      if (this.host.local) {
        try {
          localDeleted = await this.host.queueLocal(() => this.host.local!.del(target));
        } catch (cause) {
          if (!this.host.remote) throw new CacheStoreError("del", "local", { cause });
          this.host.logger.error("Cache L1 delete failed.", cause, {
            event: "cache.l1DeleteFailed",
          });
        }
      }

      let deleted = localDeleted;
      if (this.host.remote) {
        try {
          deleted = await this.host.remote.del(target);
        } catch (cause) {
          throw new CacheStoreError("del", "remote", { cause });
        }
      }
      await publishInvalidation(this.host, { keys: [key] });
      return deleted;
    });
  }

  async mdelValue(keys: readonly string[]): Promise<number> {
    this.host.assertOpen();
    if (!isArray(keys)) {
      throw new CacheConfigurationError("Cache mdel keys must be an array.");
    }

    const logicalKeys: string[] = [];
    const targets: string[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const target = this.host.physicalKey(key);
      if (seen.has(key)) continue;
      seen.add(key);
      logicalKeys.push(key);
      targets.push(target);
    }
    if (targets.length === 0) return 0;

    return this.host.guard.withKeyMutations(targets, async () => {
      let localDeleted = 0;
      if (this.host.local) {
        try {
          localDeleted = await this.host.queueLocal(async () => {
            if (isFunc(this.host.local!.mdel)) {
              return this.host.local!.mdel(targets);
            }
            let count = 0;
            for (const target of targets) {
              if (await this.host.local!.del(target)) count++;
            }
            return count;
          });
        } catch (cause) {
          if (!this.host.remote) throw new CacheStoreError("del", "local", { cause });
          this.host.logger.error("Cache L1 delete failed.", cause, {
            event: "cache.l1DeleteFailed",
          });
        }
      }

      let deleted = localDeleted;
      if (this.host.remote) {
        try {
          if (isFunc(this.host.remote.mdel)) {
            deleted = await this.host.remote.mdel(targets);
          } else {
            const results = await settleBatch(
              targets.map(async (target) => this.host.remote!.del(target)),
            );
            deleted = results.reduce((sum, existed) => sum + (existed ? 1 : 0), 0);
          }
        } catch (cause) {
          await this.#publishAfterFailedBatch(logicalKeys);
          throw new CacheStoreError("del", "remote", { cause });
        }
      }
      await publishKeyInvalidations(this.host, logicalKeys);
      return deleted;
    });
  }

  async getKeysByPatternValue(pattern: string): Promise<string[]> {
    this.host.assertOpen();
    assertCachePattern(pattern, this.host.maxKeyLength);
    const store = this.#keyStore();
    const physical = physicalPattern(this.host.namespace, pattern);

    let raw: readonly string[];
    try {
      raw = await store.store.keys!(physical);
    } catch (cause) {
      throw new CacheStoreError("keys", store.label, { cause });
    }
    if (!isArray(raw)) {
      throw new CacheStoreError("keys", store.label, {
        cause: new TypeError("Cache store keys() must return an array."),
      });
    }

    const prefix = this.host.namespace === "" ? "" : `${this.host.namespace}:`;

    // 原生 MemoryStore.keys() 已按 matchGlob(physical, key) 精确过滤且无重复，跳过冗余 Glob 复核与 Set 去重。
    if (store.store instanceof MemoryStore && store.store.keys === MemoryStore.prototype.keys) {
      const result: string[] = [];
      for (const physicalKeyValue of raw) {
        const key = prefix === "" ? physicalKeyValue : physicalKeyValue.slice(prefix.length);
        if (key.length > 0 && key.length <= this.host.maxKeyLength) result.push(key);
      }
      return result;
    }

    const keys = new Set<string>();
    for (const physicalKeyValue of raw) {
      if (!isString(physicalKeyValue) || !physicalKeyValue.startsWith(prefix)) continue;
      if (!matchGlob(physical, physicalKeyValue)) continue;
      const key = prefix === "" ? physicalKeyValue : physicalKeyValue.slice(prefix.length);
      if (key.length > 0 && key.length <= this.host.maxKeyLength) keys.add(key);
    }
    return [...keys];
  }

  async delByPatternValue(pattern: string): Promise<number> {
    this.host.assertOpen();
    assertCachePattern(pattern, this.host.maxKeyLength);
    const target = physicalPattern(this.host.namespace, pattern);
    return this.host.guard.withNamespaceMutation(async () => {
      let localCount = 0;

      if (this.host.local) {
        try {
          localCount = await this.host.queueLocal(() => this.host.local!.delByPattern(target));
        } catch (cause) {
          if (!this.host.remote) throw new CacheStoreError("delByPattern", "local", { cause });
          this.host.logger.error("Cache L1 pattern delete failed.", cause, {
            event: "cache.l1PatternDeleteFailed",
          });
        }
      }

      let deleted = localCount;
      if (this.host.remote) {
        try {
          deleted = await this.host.remote.delByPattern(target);
        } catch (cause) {
          throw new CacheStoreError("delByPattern", "remote", { cause });
        }
      }
      await publishInvalidation(this.host, { pattern });
      return deleted;
    });
  }

  async clearValue(): Promise<void> {
    this.host.assertOpen();
    await this.host.guard.withNamespaceMutation(async () => {
      await clearCacheStore(
        this.host.local,
        this.host.namespace,
        "local",
        this.host.remote === undefined,
        (op) => this.host.queueLocal(op),
        this.host.logger,
      );
      if (this.host.remote) {
        await clearCacheStore(
          this.host.remote,
          this.host.namespace,
          "remote",
          true,
          undefined,
          this.host.logger,
        );
      }
      await publishInvalidation(this.host, { clear: true });
    });
  }

  async #publishAfterFailedBatch(keys: readonly string[]): Promise<void> {
    try {
      await publishKeyInvalidations(this.host, keys);
    } catch (cause) {
      this.host.logger.error("Cache invalidation after a failed batch also failed.", cause, {
        event: "cache.notifyPublishFailed",
      });
    }
  }

  #keyStore(): { readonly store: CacheStore; readonly label: string } {
    const store = this.host.remote ?? this.host.local;
    const label = this.host.remote ? "remote" : "local";
    if (!store || !isFunc(store.keys)) {
      throw new CacheConfigurationError(`Cache store "${label}" does not support key iteration.`);
    }
    return { store, label };
  }

  async #invalidateLocal(key: string): Promise<void> {
    if (this.host.isClosed() || !this.host.local) return;
    try {
      await this.host.queueLocal(async () => {
        if (this.host.isClosed() || !this.host.local) return;
        await this.host.local.del(key);
      });
    } catch (cause) {
      this.host.logger.error("Cache L1 invalidation failed.", cause, {
        event: "cache.l1InvalidationFailed",
      });
    }
  }

  async #invalidateLocalKeys(keys: readonly string[]): Promise<void> {
    if (this.host.isClosed() || !this.host.local || keys.length === 0) return;
    try {
      await this.host.queueLocal(async () => {
        if (this.host.isClosed() || !this.host.local) return;
        if (isFunc(this.host.local.mdel)) {
          await this.host.local.mdel(keys);
          return;
        }
        for (const key of keys) await this.host.local.del(key);
      });
    } catch (cause) {
      this.host.logger.error("Cache L1 invalidation failed.", cause, {
        event: "cache.l1InvalidationFailed",
      });
    }
  }
}
