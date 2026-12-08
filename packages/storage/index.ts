export { createStorage, createStorageManager, Storage, StorageManager } from "./src/storage.ts";
export type { StorageManagerOptions, StorageOptions } from "./src/storage.ts";

export { StorageModule } from "./src/module.ts";
export type { StorageModuleAsyncOptions, StorageModuleOptions } from "./src/module.ts";

export { MemoryStorageDriver } from "./src/drivers/memory.ts";
export type { MemoryStorageDriverOptions } from "./src/drivers/memory.ts";

export { LocalStorageDriver } from "./src/drivers/local.ts";
export type { LocalStorageDriverOptions } from "./src/drivers/local.ts";

export { S3StorageDriver } from "./src/drivers/s3.ts";
export type {
  S3ClientLike,
  S3FileLike,
  S3ListItemLike,
  S3ListResponseLike,
  S3StatsLike,
  S3StorageDriverOptions,
  S3WriterLike,
} from "./src/drivers/s3.ts";

export {
  inferContentType,
  joinStorageKey,
  normalizeStorageKey,
  normalizeStoragePrefix,
  stripStoragePrefix,
} from "./src/key.ts";
export type { NormalizeStorageKeyOptions, NormalizeStoragePrefixOptions } from "./src/key.ts";

export type {
  StorageAcl,
  StorageCopyOptions,
  StorageData,
  StorageDriver,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectMetadata,
  StorageObservation,
  StorageObserver,
  StorageOperation,
  StorageOperationOutcome,
  StoragePresignMethod,
  StoragePresignOptions,
  StoragePutOptions,
  StorageRange,
  StorageReadResult,
} from "./src/contracts.ts";

export {
  STORAGE_ERROR_CODES,
  StorageCapabilityError,
  StorageClosedError,
  StorageConfigurationError,
  StorageDriverError,
  StorageError,
  StorageKeyError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "./src/errors.ts";
export type { StorageErrorCode } from "./src/errors.ts";
