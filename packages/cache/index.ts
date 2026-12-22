export { Cache, createCache } from "./src/cache/index.ts";
export type { ScopedCache } from "./src/cache/index.ts";
export { CacheModule } from "./src/module.ts";

export { MemoryStore } from "./src/stores/memory-store.ts";
export type { MemoryStoreOptions } from "./src/stores/memory-store.ts";
export { JsonCacheSerializer } from "./src/serializers/json.ts";

export type {
  CacheInvalidationMessage,
  CacheNotifier,
  CacheObservation,
  CacheObserver,
  CacheOperation,
  CacheOperationOutcome,
  CacheSerializer,
  JsonValue,
  CacheSetOptions,
  CacheStore,
  CacheStoreSetEntry,
  CacheStoreSetOptions,
  CacheStoreValueWithTtl,
} from "./src/contracts.ts";
export type {
  CacheConsistencyOptions,
  CacheFailureOptions,
  CacheLocalOptions,
  CacheModuleAsyncOptions,
  CacheModuleOptions,
  CacheOptions,
  CacheRemoteOptions,
  CacheSingleflightOptions,
} from "./src/config.ts";

export {
  CacheConfigurationError,
  CacheError,
  CacheKeyError,
  CacheNotifierError,
  CacheSerializationError,
  CacheStoreError,
} from "./src/errors.ts";
