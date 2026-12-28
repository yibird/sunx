import {
  createToken,
  defineModule,
  LOGGER,
  type AsyncModuleConfig,
  type DynamicModule,
  type Logger,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import {
  isArray,
  isBoolean,
  isFunc,
  isNumber,
  isPositiveInteger,
  isRecord,
  isString,
} from "@sunxjs/core/internal";
import { StorageConfigurationError } from "./errors.ts";
import { DEFAULT_MAX_KEY_LENGTH, normalizeStoragePrefix } from "./key.ts";
import { isStorageDriver } from "./storage/config.ts";
import {
  createStorageManager,
  Storage,
  StorageManager,
  type StorageManagerOptions,
  type StorageOptions,
} from "./storage/index.ts";

/** `StorageModule.forRoot()` 配置：支持单磁盘 `StorageOptions` 或多磁盘 `StorageManagerOptions`。 */
export type StorageModuleOptions = (StorageOptions | StorageManagerOptions) & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

/** `StorageModule.forRootAsync()` 异步配置；`imports` 用于声明工厂依赖所在的模块。 */
export type StorageModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<StorageOptions | StorageManagerOptions, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

const STORAGE_OPTIONS = createToken<StorageModuleOptions>("sunx:storage:options");
const STORAGE_BASE_MODULE = defineModule({ name: "StorageModule" });

function assertStorageOptionsShape(config: unknown, label: string): void {
  if (!isRecord(config)) {
    throw new StorageConfigurationError(`${label} must be an object.`);
  }
  const maxKeyLength =
    config.maxKeyLength === undefined ? DEFAULT_MAX_KEY_LENGTH : config.maxKeyLength;
  if (!isPositiveInteger(maxKeyLength)) {
    throw new StorageConfigurationError("maxKeyLength must be a positive integer.");
  }
  const allowLeadingSlash =
    config.allowLeadingSlash === undefined ? true : config.allowLeadingSlash;
  if (!isBoolean(allowLeadingSlash)) {
    throw new StorageConfigurationError("allowLeadingSlash must be a boolean.");
  }
  if (
    config.maxObjectSize !== undefined &&
    (!isNumber(config.maxObjectSize) ||
      !Number.isInteger(config.maxObjectSize) ||
      config.maxObjectSize <= 0)
  ) {
    throw new StorageConfigurationError("maxObjectSize must be a positive integer.");
  }
  if (
    config.defaultPresignExpiresInSeconds !== undefined &&
    (!isNumber(config.defaultPresignExpiresInSeconds) ||
      !Number.isInteger(config.defaultPresignExpiresInSeconds) ||
      config.defaultPresignExpiresInSeconds <= 0)
  ) {
    throw new StorageConfigurationError(
      "defaultPresignExpiresInSeconds must be a positive integer.",
    );
  }
  if (config.prefix !== undefined && !isString(config.prefix)) {
    throw new StorageConfigurationError("Invalid storage prefix.");
  }
  try {
    normalizeStoragePrefix(config.prefix, { maxKeyLength, allowLeadingSlash });
  } catch (cause) {
    throw new StorageConfigurationError("Invalid storage prefix.", { cause });
  }
}

function assertModuleOptions(config: unknown): asserts config is StorageModuleOptions {
  if (!isRecord(config)) {
    throw new StorageConfigurationError("StorageModule options must be a plain object.");
  }
  if ("disks" in config && config.disks !== undefined) {
    if ("defaultDisk" in config && config.defaultDisk !== undefined) {
      throw new StorageConfigurationError(
        'Unknown option "defaultDisk" in StorageModule options. Use "default" instead.',
      );
    }
    if (!isRecord(config.disks)) {
      throw new StorageConfigurationError("StorageManager requires a non-empty disks map.");
    }
    const entries = Object.entries(config.disks);
    if (entries.length === 0) {
      throw new StorageConfigurationError("StorageManager requires at least one disk.");
    }
    const names = new Set<string>();
    for (const [rawName, diskConfig] of entries) {
      const name = rawName.trim();
      if (name.length === 0 || name !== rawName) {
        throw new StorageConfigurationError(`Invalid storage disk name "${rawName}".`);
      }
      names.add(name);
      if (!(diskConfig instanceof Storage) && !isStorageDriver(diskConfig)) {
        assertStorageOptionsShape(diskConfig as StorageOptions, `Storage disk "${name}" options`);
      }
    }
    if (config.default !== undefined) {
      if (!isString(config.default) || !names.has(config.default)) {
        throw new StorageConfigurationError(
          `Default storage disk "${String(config.default)}" is not defined in disks.`,
        );
      }
    } else if (!names.has("default") && names.size > 1) {
      throw new StorageConfigurationError(
        'StorageManager requires an explicit "default" disk name when multiple disks are configured.',
      );
    }
    return;
  }
  assertStorageOptionsShape(config as StorageOptions, "StorageModule options");
}

function isStorageManagerOptions(options: StorageModuleOptions): options is StorageManagerOptions {
  return "disks" in options && options.disks !== undefined;
}

const storageManagerProvider = {
  provide: StorageManager,
  inject: [STORAGE_OPTIONS, LOGGER],
  useFactory: (config: StorageModuleOptions, logger: Logger): StorageManager => {
    assertModuleOptions(config);
    // 直接透传原始 Logger，交由 StorageManager / Storage 单次包裹 package: "storage"。
    const resolvedLogger = config.logger ?? logger;
    if (isStorageManagerOptions(config)) {
      return createStorageManager({
        ...config,
        logger: resolvedLogger,
      });
    }
    return createStorageManager({
      default: "default",
      disks: {
        default: config,
      },
      logger: resolvedLogger,
    });
  },
};

const defaultStorageProvider = {
  provide: Storage,
  inject: [StorageManager],
  useFactory: (manager: StorageManager): Storage => manager.default,
};

function assertOptionalGlobal(value: unknown, caller: string): boolean {
  if (value === undefined) return false;
  if (!isBoolean(value)) {
    throw new StorageConfigurationError(`${caller} global must be a boolean.`);
  }
  return value;
}

/**
 * 将 `Storage`（默认磁盘）与 `StorageManager`（多磁盘注册表）作为普通 Core Provider 注册；
 * 复用 Core 生命周期，在应用停止或启动回滚时自动关闭受管磁盘。
 */
export class StorageModule {
  /** 注册同步配置（支持单磁盘或命名多磁盘模式），调用期即刻校验外层结构。 */
  static forRoot(options: StorageModuleOptions = {}): DynamicModule {
    assertModuleOptions(options);
    const global = assertOptionalGlobal(options.global, "StorageModule.forRoot");
    return {
      module: STORAGE_BASE_MODULE,
      rootToken: StorageManager,
      global,
      providers: [
        { provide: STORAGE_OPTIONS, useValue: options },
        storageManagerProvider,
        defaultStorageProvider,
      ],
      exports: [Storage, StorageManager],
    };
  }

  /**
   * 从容器 Provider 异步构造存储配置（支持单磁盘或命名多磁盘模式）；
   * 调用期即刻校验异步配置外层结构，并在工厂解析后校验返回对象。
   */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: StorageModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options)) {
      throw new StorageConfigurationError(
        "StorageModule.forRootAsync options must be a plain object.",
      );
    }
    if (!isFunc(options.useFactory)) {
      throw new StorageConfigurationError(
        "StorageModule.forRootAsync requires a useFactory function.",
      );
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new StorageConfigurationError("StorageModule.forRootAsync inject must be an array.");
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new StorageConfigurationError("StorageModule.forRootAsync imports must be an array.");
    }
    const global = assertOptionalGlobal(options.global, "StorageModule.forRootAsync");

    return {
      module: STORAGE_BASE_MODULE,
      rootToken: StorageManager,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: STORAGE_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) => {
            const resolved = await options.useFactory(...(dependencies as ResolvedDependencies<D>));
            assertModuleOptions(resolved);
            return resolved;
          },
        },
        storageManagerProvider,
        defaultStorageProvider,
      ],
      exports: [Storage, StorageManager],
    };
  }
}
