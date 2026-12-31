import type { CacheObserver } from "./contracts.ts";
import { CacheConfigurationError } from "./errors.ts";
import { assertNamespace } from "./key.ts";
import { JsonCacheSerializer } from "./serializers/json.ts";
import {
  MAX_SWEEP_INTERVAL_MS,
  assertCacheTtl,
  assertStore,
  assertSerializer,
  assertNotifier,
  positiveInteger,
  assertObserver,
  assertOptionalBoolean,
} from "./validation.ts";
import type { CacheFailureOptions, CacheOptions, NormalizedCacheOptions } from "./config.ts";
import { isArray, isNumber } from "@sunxjs/core/internal";

/** 校验并规范化 `CacheOptions`；任何非法配置在创建阶段即快速失败（Fail-Closed）。 */
export function normalizeCacheOptions(options: CacheOptions<unknown> = {}): NormalizedCacheOptions {
  if (typeof options !== "object" || options === null || isArray(options)) {
    throw new CacheConfigurationError("Cache options must be a plain object.");
  }

  if ("ttl" in options && options.ttl !== undefined) {
    throw new CacheConfigurationError(
      'Unknown option "ttl" in CacheOptions. Use "defaultTtl" instead.',
    );
  }
  for (const name of ["local", "remote", "consistency", "singleflight", "failures"] as const) {
    const group = options[name];
    if (group !== undefined && (typeof group !== "object" || group === null || isArray(group))) {
      throw new CacheConfigurationError(`Cache option "${name}" must be an object.`);
    }
  }

  let namespace: string;
  try {
    // 显式区分 `undefined` 与 `null`/非字符串，防止 `null ?? ""` 静默吞掉非法配置。
    namespace = assertNamespace(options.namespace === undefined ? "" : options.namespace);
  } catch (cause) {
    throw new CacheConfigurationError("Invalid cache namespace.", { cause });
  }

  const defaultTtl =
    options.defaultTtl === undefined ? 0 : assertCacheTtl(options.defaultTtl, "defaultTtl");
  const maxKeyLength = positiveInteger(options.maxKeyLength, 1024, "maxKeyLength");
  const serializer =
    options.serializer === undefined ? new JsonCacheSerializer() : options.serializer;
  assertSerializer(serializer);

  const local = options.local;
  const remote = options.remote;
  if (local && "ttl" in local && local.ttl !== undefined) {
    throw new CacheConfigurationError(
      'Unknown option "local.ttl" in CacheOptions. Use "defaultTtl" for writes or "local.defaultTtl" for L1 backfills.',
    );
  }
  if (remote && "ttl" in remote && remote.ttl !== undefined) {
    throw new CacheConfigurationError(
      'Unknown option "remote.ttl" in CacheOptions. Use top-level "defaultTtl" or pass { ttl } per write.',
    );
  }
  const localEnabled = assertOptionalBoolean(local?.enabled, "local.enabled") ?? true;
  const remoteEnabled =
    assertOptionalBoolean(remote?.enabled, "remote.enabled") ?? remote?.store !== undefined;
  const singleflightEnabled =
    assertOptionalBoolean(options.singleflight?.enabled, "singleflight.enabled") ?? true;
  const localOwnsOption = assertOptionalBoolean(local?.ownsStore, "local.ownsStore");
  const remoteOwnsOption = assertOptionalBoolean(remote?.ownsStore, "remote.ownsStore");
  const notifierOwnsOption = assertOptionalBoolean(
    options.consistency?.ownsNotifier,
    "consistency.ownsNotifier",
  );

  if (localEnabled) {
    if (local?.store !== undefined) {
      assertStore(local.store, "local");
      if (local.maxEntries !== undefined || local.sweepInterval !== undefined) {
        throw new CacheConfigurationError(
          "local.maxEntries/sweepInterval only apply to a Cache-created MemoryStore.",
        );
      }
    } else if (localOwnsOption !== undefined) {
      throw new CacheConfigurationError("local.ownsStore only applies to a custom local.store.");
    }
  } else if (
    local?.store !== undefined ||
    localOwnsOption !== undefined ||
    local?.defaultTtl !== undefined ||
    local?.maxEntries !== undefined ||
    local?.sweepInterval !== undefined
  ) {
    throw new CacheConfigurationError(
      "local options cannot be provided when local.enabled is false.",
    );
  }

  if (remoteEnabled) {
    if (remote?.store === undefined) {
      throw new CacheConfigurationError("remote.store is required when remote caching is enabled.");
    }
    assertStore(remote.store, "remote");
  } else if (remote?.store !== undefined || remoteOwnsOption !== undefined) {
    throw new CacheConfigurationError("remote.store/ownsStore requires remote.enabled to be true.");
  }

  if (!localEnabled && !remoteEnabled) {
    throw new CacheConfigurationError("Cache requires at least one of local or remote caching.");
  }

  const localTtl = local?.defaultTtl;
  const consistencyTtl = options.consistency?.localTtl;
  if (localTtl !== undefined) assertCacheTtl(localTtl, "local.defaultTtl");
  if (consistencyTtl !== undefined) assertCacheTtl(consistencyTtl, "consistency.localTtl");
  if (localTtl !== undefined && consistencyTtl !== undefined && localTtl !== consistencyTtl) {
    throw new CacheConfigurationError(
      "local.defaultTtl and consistency.localTtl must match when both are provided.",
    );
  }
  if (!localEnabled && consistencyTtl !== undefined) {
    throw new CacheConfigurationError(
      "consistency.localTtl cannot be provided when local caching is disabled.",
    );
  }
  const localBackfillTtl = consistencyTtl ?? localTtl ?? 30_000;

  const localMaxEntries = positiveInteger(local?.maxEntries, 10_000, "local.maxEntries");
  const localSweepInterval = local?.sweepInterval ?? 0;
  if (
    !isNumber(localSweepInterval) ||
    !Number.isFinite(localSweepInterval) ||
    localSweepInterval < 0 ||
    localSweepInterval > MAX_SWEEP_INTERVAL_MS
  ) {
    throw new CacheConfigurationError(
      `local.sweepInterval must be a finite number between 0 and ${MAX_SWEEP_INTERVAL_MS}.`,
    );
  }

  const notifier = options.consistency?.notifier;
  if (notifier !== undefined) {
    assertNotifier(notifier);
  } else if (notifierOwnsOption !== undefined) {
    throw new CacheConfigurationError("consistency.ownsNotifier requires consistency.notifier.");
  }
  if (
    options.consistency?.onReconnect !== undefined &&
    options.consistency.onReconnect !== "clear-local"
  ) {
    throw new CacheConfigurationError(
      'consistency.onReconnect currently supports only "clear-local".',
    );
  }

  const observers: CacheObserver[] = [];
  if (options.observer !== undefined) {
    assertObserver(options.observer, "Cache observer");
    if (options.observer.onOperation !== undefined) observers.push(options.observer);
  }
  if (options.observers !== undefined) {
    if (!isArray(options.observers)) {
      throw new CacheConfigurationError("Cache observers must be an array when provided.");
    }
    for (let i = 0; i < options.observers.length; i++) {
      const candidate = options.observers[i];
      assertObserver(candidate, `Cache observers[${i}]`);
      if (candidate!.onOperation !== undefined) observers.push(candidate!);
    }
  }

  const failures: Required<CacheFailureOptions> = {
    onReadError: options.failures?.onReadError ?? "throw",
    onWriteError: options.failures?.onWriteError ?? "throw",
    onNotifyError: options.failures?.onNotifyError ?? "log",
  };
  if (failures.onReadError !== "throw" && failures.onReadError !== "miss") {
    throw new CacheConfigurationError('failures.onReadError must be "throw" or "miss".');
  }
  if (failures.onWriteError !== "throw") {
    throw new CacheConfigurationError('failures.onWriteError must be "throw".');
  }
  if (failures.onNotifyError !== "throw" && failures.onNotifyError !== "log") {
    throw new CacheConfigurationError('failures.onNotifyError must be "throw" or "log".');
  }

  return {
    namespace,
    defaultTtl,
    maxKeyLength,
    serializer,
    localEnabled,
    localStore: local?.store,
    ownsLocalStore: localEnabled
      ? local?.store === undefined
        ? true
        : (localOwnsOption ?? false)
      : false,
    localMaxEntries,
    localSweepInterval,
    localBackfillTtl,
    remoteEnabled,
    remoteStore: remote?.store,
    ownsRemoteStore: remoteEnabled ? (remoteOwnsOption ?? false) : false,
    notifier,
    ownsNotifier: notifier !== undefined ? (notifierOwnsOption ?? false) : false,
    singleflightEnabled,
    failures,
    observers,
  };
}
