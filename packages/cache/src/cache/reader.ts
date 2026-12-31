import { isArray, isFunc, isPromiseLike } from "@sunxjs/core/internal";
import { CacheConfigurationError } from "../errors.ts";
import type { CacheStoreContext } from "./store-context.ts";
import { normalizeTtl, type KeyToken } from "./utils.ts";
import {
  deserializeValue,
  readRemoteWithTtl,
  readStoreBatch,
  readStoreBatchWithTtl,
  readStoreKey,
  readStoreTtl,
  settleBatch,
} from "./store-ops.ts";

/** 从本地和远端读取，只有代际未变时才允许回填本地缓存。 */
export class CacheReader {
  constructor(private readonly host: CacheStoreContext) {}

  async getValue<T>(key: string): Promise<T | undefined> {
    this.host.assertOpen();
    const target = this.host.physicalKey(key);

    if (this.host.local) {
      let raw: string | undefined;
      try {
        raw = await this.host.local.get(target);
      } catch (cause) {
        this.host.readError("get", "local", cause);
      }
      if (raw !== undefined) return deserializeValue<T>(this.host.serializer, raw);
    }

    if (!this.host.remote) return undefined;
    return this.getRemoteValue<T>(target);
  }

  /** 读取 L2 并在多级模式下受代际保护地回填 L1；若 L2 实现 `getWithTtl()` 则单次 RPC 完成读取与 TTL 获取。 */
  async getRemoteValue<T>(target: string): Promise<T | undefined> {
    const remote = this.host.remote!;
    if (!this.host.local) {
      const raw = await readStoreKey(remote, "remote", target, this.host.readError);
      if (raw === undefined) return undefined;
      return deserializeValue<T>(this.host.serializer, raw);
    }

    const token = this.host.guard.capture(target);
    try {
      if (isFunc(remote.getWithTtl)) {
        const startedAt = performance.now();
        const entry = await readRemoteWithTtl(remote, target, this.host.readError);
        if (entry === undefined) return undefined;

        const decoded = deserializeValue<T>(this.host.serializer, entry.value);
        const value = isPromiseLike(decoded) ? await decoded : decoded;
        await this.#backfillLocalWithTtl(
          target,
          entry.value,
          normalizeTtl(entry.ttl),
          startedAt,
          token,
        );
        return value;
      }

      const startedAt = performance.now();
      const raw = await readStoreKey(remote, "remote", target, this.host.readError);
      if (raw === undefined) return undefined;

      const decoded = deserializeValue<T>(this.host.serializer, raw);
      const value = isPromiseLike(decoded) ? await decoded : decoded;
      await this.#backfillLocal(target, raw, token, startedAt);
      return value;
    } finally {
      this.host.guard.release(token);
    }
  }

  async mgetValue<T>(keys: readonly string[]): Promise<Map<string, T>> {
    this.host.assertOpen();
    if (!isArray(keys)) {
      throw new CacheConfigurationError("Cache mget keys must be an array.");
    }

    const unique: Array<{ readonly key: string; readonly target: string }> = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const target = this.host.physicalKey(key);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ key, target });
    }
    if (unique.length === 0) return new Map<string, T>();

    const found = new Map<number, T>();
    const misses: Array<{ readonly index: number; readonly key: string; readonly target: string }> =
      [];

    if (this.host.local) {
      if (isFunc(this.host.local.mget)) {
        const raws = await readStoreBatch(
          this.host.local,
          "local",
          unique.map((item) => item.target),
          this.host.readError,
        );
        if (raws === undefined) {
          for (let i = 0; i < unique.length; i++) {
            const item = unique[i]!;
            misses.push({ index: i, key: item.key, target: item.target });
          }
        } else {
          const pending: Promise<unknown>[] = [];
          try {
            for (let i = 0; i < unique.length; i++) {
              const raw = raws[i];
              if (raw !== undefined) {
                const decoded = deserializeValue<T>(this.host.serializer, raw);
                if (isPromiseLike(decoded)) {
                  pending.push(Promise.resolve(decoded).then((value) => found.set(i, value)));
                } else {
                  found.set(i, decoded);
                }
              } else {
                const item = unique[i]!;
                misses.push({ index: i, key: item.key, target: item.target });
              }
            }
          } catch (error) {
            void Promise.allSettled(pending);
            throw error;
          }
          if (pending.length > 0) await Promise.all(pending);
        }
      } else {
        await Promise.all(
          unique.map(async (item, index) => {
            const raw = await readStoreKey(
              this.host.local!,
              "local",
              item.target,
              this.host.readError,
            );
            if (raw !== undefined) {
              found.set(index, await deserializeValue<T>(this.host.serializer, raw));
            } else {
              misses.push({ index, key: item.key, target: item.target });
            }
          }),
        );
      }
    } else {
      for (let i = 0; i < unique.length; i++) {
        const item = unique[i]!;
        misses.push({ index: i, key: item.key, target: item.target });
      }
    }

    if (this.host.remote && misses.length > 0) {
      if (this.host.local && isFunc(this.host.remote.mgetWithTtl)) {
        const tokens = misses.map((item) => this.host.guard.capture(item.target));
        const startedAt = performance.now();
        try {
          const entries = await readStoreBatchWithTtl(
            this.host.remote,
            "remote",
            misses.map((item) => item.target),
            this.host.readError,
          );
          if (entries !== undefined) {
            await settleBatch(
              misses.map(async (item, idx) => {
                const entry = entries[idx];
                if (entry === undefined) return;
                const decoded = deserializeValue<T>(this.host.serializer, entry.value);
                const value = isPromiseLike(decoded) ? await decoded : decoded;
                found.set(item.index, value);
                await this.#backfillLocalWithTtl(
                  item.target,
                  entry.value,
                  normalizeTtl(entry.ttl),
                  startedAt,
                  tokens[idx]!,
                );
              }),
            );
          }
        } finally {
          for (const token of tokens) this.host.guard.release(token);
        }
      } else if (
        isFunc(this.host.remote.mget) &&
        (!this.host.local || !isFunc(this.host.remote.getWithTtl))
      ) {
        const tokens = this.host.local
          ? misses.map((item) => this.host.guard.capture(item.target))
          : undefined;
        const startedAt = performance.now();
        try {
          const raws = await readStoreBatch(
            this.host.remote,
            "remote",
            misses.map((item) => item.target),
            this.host.readError,
          );
          if (raws !== undefined) {
            await settleBatch(
              misses.map(async (item, idx) => {
                const raw = raws[idx];
                if (raw === undefined) return;
                const decoded = deserializeValue<T>(this.host.serializer, raw);
                const value = isPromiseLike(decoded) ? await decoded : decoded;
                found.set(item.index, value);
                if (tokens) await this.#backfillLocal(item.target, raw, tokens[idx]!, startedAt);
              }),
            );
          }
        } finally {
          if (tokens) {
            for (const token of tokens) this.host.guard.release(token);
          }
        }
      } else {
        await Promise.all(
          misses.map(async (item) => {
            const value = await this.getRemoteValue<T>(item.target);
            if (value !== undefined) found.set(item.index, value);
          }),
        );
      }
    }

    const result = new Map<string, T>();
    for (let i = 0; i < unique.length; i++) {
      if (found.has(i)) result.set(unique[i]!.key, found.get(i)!);
    }
    return result;
  }

  async hasValue(key: string): Promise<boolean> {
    this.host.assertOpen();
    const target = this.host.physicalKey(key);
    if (this.host.local) {
      try {
        if (await this.host.local.has(target)) return true;
      } catch (cause) {
        this.host.readError("has", "local", cause);
      }
    }
    if (!this.host.remote) return false;
    try {
      return await this.host.remote.has(target);
    } catch (cause) {
      this.host.readError("has", "remote", cause);
      return false;
    }
  }

  async getTtlValue(key: string): Promise<number> {
    this.host.assertOpen();
    const target = this.host.physicalKey(key);
    if (!this.host.remote) {
      try {
        return normalizeTtl(await this.host.local!.getTtl(target));
      } catch (cause) {
        this.host.readError("getTtl", "local", cause);
        return 0;
      }
    }
    return readStoreTtl(this.host.remote, "remote", target, this.host.readError);
  }

  async #backfillLocal(
    target: string,
    raw: string,
    token: KeyToken,
    startedAt: number,
  ): Promise<void> {
    if (
      this.host.isClosed() ||
      !this.host.local ||
      !this.host.remote ||
      !this.host.guard.isFresh(token)
    )
      return;
    let remaining: number;
    try {
      remaining = normalizeTtl(await this.host.remote.getTtl(target));
      // Separate reads cannot establish that an eternal TTL belongs to the original value.
      if (remaining === 0 || (remaining === -1 && this.host.localBackfillTtl === 0)) return;
      if (!this.host.guard.isFresh(token) || this.host.isClosed()) return;
      if ((await this.host.remote.get(target)) !== raw) return;
    } catch (cause) {
      this.host.logger.error("Cache L1 backfill TTL read failed.", cause, {
        event: "cache.l1BackfillFailed",
      });
      return;
    }
    await this.#backfillLocalWithTtl(target, raw, remaining, startedAt, token);
  }

  async #backfillLocalWithTtl(
    target: string,
    raw: string,
    remaining: number,
    startedAt: number,
    token: KeyToken,
  ): Promise<void> {
    if (
      remaining === 0 ||
      this.host.isClosed() ||
      !this.host.local ||
      !this.host.guard.isFresh(token)
    )
      return;

    try {
      await this.host.queueLocal(async () => {
        if (this.host.isClosed() || !this.host.guard.isFresh(token)) return;
        let ttl: number;
        if (remaining === -1) {
          ttl = this.host.localBackfillTtl;
        } else {
          const elapsed = Math.max(0, performance.now() - startedAt);
          const adjusted = remaining - elapsed;
          if (adjusted <= 0) return;
          ttl =
            this.host.localBackfillTtl > 0
              ? Math.min(this.host.localBackfillTtl, adjusted)
              : adjusted;
        }
        await this.host.local!.set(target, raw, { ttl });
      });
    } catch (cause) {
      this.host.logger.error("Cache L1 backfill failed.", cause, {
        event: "cache.l1BackfillFailed",
      });
    }
  }
}
