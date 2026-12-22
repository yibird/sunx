import { createLogger, packageLogger, type Logger } from "@sunxjs/core";
import { isPositiveInteger } from "@sunxjs/core/internal";
import type {
  StorageCopyOptions,
  StorageDriver,
  StorageObserver,
  StoragePresignMethod,
} from "../contracts.ts";
import { MemoryStorageDriver } from "../drivers/memory.ts";
import { StorageConfigurationError } from "../errors.ts";
import { DEFAULT_MAX_KEY_LENGTH, normalizeStoragePrefix } from "../key.ts";
import type { Storage } from "./storage.ts";

export const DEFAULT_PRESIGN_EXPIRES_IN_SECONDS = 900;
export const DELETE_MANY_CONCURRENCY = 16;
export const VALID_PRESIGN_METHODS = new Set<StoragePresignMethod>([
  "GET",
  "PUT",
  "HEAD",
  "DELETE",
]);
export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/** `Storage` 门面配置选项。 */
export interface StorageOptions {
  /** 底层存储驱动；未提供时自动创建并拥有一个 `MemoryStorageDriver`。 */
  readonly driver?: StorageDriver;
  /** 可选命名空间前缀（如 `"app"` 或 `"tenants/acme"`）；所有读写与列举均自动隔离在此前缀下。 */
  readonly prefix?: string;
  /** 逻辑 Key 与物理 Key 的最大 UTF-8 字节长度，默认 `1024`。 */
  readonly maxKeyLength?: number;
  /** 单次写入/复制的最大字节数限制；超出时抛出 `StorageSizeLimitError`。 */
  readonly maxObjectSize?: number;
  /** 是否允许对象 Key 带单个前导 `/` 并自动剥离，默认 `true`。 */
  readonly allowLeadingSlash?: boolean;
  /** `presign()` 默认过期秒数，默认 `900`（15 分钟）。 */
  readonly defaultPresignExpiresInSeconds?: number;
  /** 是否由 `Storage.close()` 接管底层驱动的关闭生命周期；默认仅接管内部自动创建的驱动。 */
  readonly ownsDriver?: boolean;
  /** 公共 API 操作观测钩子；同步异常与异步拒绝均会被隔离。 */
  readonly observer?: StorageObserver;
  /** 多个公共 API 操作观测钩子（与 `observer` 合并按顺序触发，彼此错误隔离）。 */
  readonly observers?: readonly StorageObserver[];
  /** Core Logger；未提供时使用静默 Logger。 */
  readonly logger?: Logger;
}

/** `StorageManager` 多磁盘配置选项；`default` 自动受限于已声明的磁盘名。 */
export interface StorageManagerOptions<Disks extends string = string> {
  /** 默认磁盘名称；仅配置单个磁盘或存在 `"default"` 磁盘时可省略。 */
  readonly default?: NoInfer<Disks>;
  /** 命名磁盘配置表，每项可为 `StorageOptions` 或已构造的 `Storage` 实例。 */
  readonly disks: Readonly<Record<Disks, StorageOptions | Storage>>;
  /** 全局默认观测器（未显式配置观测器的磁盘自动继承）。 */
  readonly observer?: StorageObserver;
  /** 全局默认多观测器列表（与 `observer` 合并，未显式配置观测器的磁盘自动继承）。 */
  readonly observers?: readonly StorageObserver[];
  /** 全局默认 Logger（未显式配置 Logger 的磁盘自动继承）。 */
  readonly logger?: Logger;
}

export interface SharedLifecycleState {
  closed: boolean;
}

export interface ResolvedKey {
  readonly logicalKey: string;
  readonly physicalKey: string;
}

export interface InternalStorageConfig {
  readonly driver: StorageDriver;
  readonly ownsDriver: boolean;
  readonly prefix: string;
  readonly maxKeyLength: number;
  readonly maxObjectSize: number | undefined;
  readonly allowLeadingSlash: boolean;
  readonly defaultPresignExpiresInSeconds: number;
  readonly observers: readonly StorageObserver[];
  readonly logger: Logger;
  readonly lifecycle: SharedLifecycleState;
  readonly isScopedView: boolean;
}

export function assertPositiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!isPositiveInteger(resolved)) {
    throw new StorageConfigurationError(`${name} must be a positive integer.`);
  }
  return resolved;
}

function assertDriver(driver: StorageDriver): void {
  if (typeof driver !== "object" || driver === null) {
    throw new StorageConfigurationError(
      "Storage driver must be an object implementing StorageDriver.",
    );
  }
  if (typeof driver.name !== "string" || driver.name.trim().length === 0) {
    throw new StorageConfigurationError("Storage driver must expose a non-empty string name.");
  }
  const methods = ["put", "get", "stat", "exists", "delete", "list"] as const;
  for (const method of methods) {
    if (typeof (driver as unknown as Record<string, unknown>)[method] !== "function") {
      throw new StorageConfigurationError(
        `Storage driver "${driver.name}" must implement ${method}().`,
      );
    }
  }
}

function assertValidObserver(observer: unknown, label: string): StorageObserver {
  if (typeof observer !== "object" || observer === null) {
    throw new StorageConfigurationError(`${label} must be an object.`);
  }
  const candidate = observer as StorageObserver;
  if (candidate.onOperation !== undefined && typeof candidate.onOperation !== "function") {
    throw new StorageConfigurationError(`${label}.onOperation must be a function.`);
  }
  return candidate;
}

/** 校验并合并单观测器 `observer` 与多观测器 `observers`，仅保留实现了 `onOperation` 的活跃项。 */
export function normalizeObservers(
  observer: StorageObserver | undefined,
  observers: readonly StorageObserver[] | undefined,
): readonly StorageObserver[] {
  const active: StorageObserver[] = [];
  if (observer !== undefined) {
    const validated = assertValidObserver(observer, "Storage observer");
    if (typeof validated.onOperation === "function") {
      active.push(validated);
    }
  }
  if (observers !== undefined) {
    if (!Array.isArray(observers)) {
      throw new StorageConfigurationError("Storage observers must be an array.");
    }
    for (let i = 0; i < observers.length; i++) {
      const validated = assertValidObserver(observers[i], `Storage observers[${i}]`);
      if (typeof validated.onOperation === "function") {
        active.push(validated);
      }
    }
  }
  return Object.freeze(active);
}

/** 急切校验并规范化单个磁盘配置，支持共享预包装 Logger 与观测器列表。 */
export function normalizeStorageConfig(
  options: StorageOptions,
  preScopedLogger?: Logger,
  preNormalizedObservers?: readonly StorageObserver[],
): InternalStorageConfig {
  if (typeof options !== "object" || options === null) {
    throw new StorageConfigurationError("Storage options must be an object.");
  }

  const maxKeyLength = assertPositiveInteger(
    options.maxKeyLength,
    DEFAULT_MAX_KEY_LENGTH,
    "maxKeyLength",
  );
  const allowLeadingSlash = options.allowLeadingSlash ?? true;
  if (typeof allowLeadingSlash !== "boolean") {
    throw new StorageConfigurationError("allowLeadingSlash must be a boolean.");
  }

  let maxObjectSize: number | undefined;
  if (options.maxObjectSize !== undefined) {
    maxObjectSize = assertPositiveInteger(options.maxObjectSize, 1, "maxObjectSize");
  }

  const defaultPresignExpiresInSeconds = assertPositiveInteger(
    options.defaultPresignExpiresInSeconds,
    DEFAULT_PRESIGN_EXPIRES_IN_SECONDS,
    "defaultPresignExpiresInSeconds",
  );

  let prefix: string;
  try {
    prefix = normalizeStoragePrefix(options.prefix, { maxKeyLength, allowLeadingSlash });
  } catch (cause) {
    throw new StorageConfigurationError("Invalid storage prefix.", { cause });
  }

  let driver: StorageDriver;
  let ownsDriver: boolean;
  if (options.driver === undefined) {
    driver = new MemoryStorageDriver({ maxKeyLength });
    ownsDriver = options.ownsDriver ?? true;
  } else {
    assertDriver(options.driver);
    driver = options.driver;
    ownsDriver = options.ownsDriver ?? false;
  }

  const observers =
    preNormalizedObservers ?? normalizeObservers(options.observer, options.observers);
  const logger =
    preScopedLogger !== undefined
      ? preScopedLogger
      : packageLogger(options.logger ?? createLogger({ level: "silent" }), "storage");

  return {
    driver,
    ownsDriver,
    prefix,
    maxKeyLength,
    maxObjectSize,
    allowLeadingSlash,
    defaultPresignExpiresInSeconds,
    observers,
    logger,
    lifecycle: { closed: false },
    isScopedView: false,
  };
}

/** 判断 `copy()` / `move()` 选项是否覆盖了任意对象元数据字段。 */
export function hasCopyMetadataOverride(options: StorageCopyOptions | undefined): boolean {
  if (!options) return false;
  return (
    options.contentType !== undefined ||
    options.contentDisposition !== undefined ||
    options.contentEncoding !== undefined ||
    options.acl !== undefined ||
    options.customMetadata !== undefined
  );
}
