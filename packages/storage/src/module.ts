import {
  createToken,
  defineModule,
  LOGGER,
  type AsyncModuleConfig,
  type DynamicModule,
  type InjectionToken,
  type Logger,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { StorageConfigurationError } from "./errors.ts";
import {
  createStorageManager,
  Storage,
  StorageManager,
  type StorageManagerOptions,
  type StorageOptions,
} from "./storage.ts";

/** `StorageModule.forRoot()` 配置：支持单磁盘 `StorageOptions` 或多磁盘 `StorageManagerOptions`。 */
export type StorageModuleOptions = StorageOptions | StorageManagerOptions;

/** `StorageModule.forRootAsync()` 异步配置；`imports` 用于声明工厂依赖所在的模块。 */
export type StorageModuleAsyncOptions<D extends readonly InjectionToken[] = readonly []> =
  AsyncModuleConfig<StorageModuleOptions, D>;

const STORAGE_OPTIONS = createToken<StorageModuleOptions>("sunx:storage:options");
const STORAGE_BASE_MODULE = defineModule({ name: "StorageModule" });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertModuleOptions(config: unknown): asserts config is StorageModuleOptions {
  if (!isPlainObject(config)) {
    throw new StorageConfigurationError("StorageModule options must be a plain object.");
  }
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

/**
 * 将 `Storage`（默认磁盘）与 `StorageManager`（多磁盘注册表）作为普通 Core Provider 注册；
 * 复用 Core 生命周期，在应用停止或启动回滚时自动关闭受管磁盘。
 */
export class StorageModule {
  /** 注册同步配置（支持单磁盘或命名多磁盘模式），调用期即刻校验外层结构。 */
  static forRoot(options: StorageModuleOptions = {}): DynamicModule {
    assertModuleOptions(options);
    return {
      module: STORAGE_BASE_MODULE,
      rootToken: StorageManager,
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
  static forRootAsync<const D extends readonly InjectionToken[] = readonly []>(
    options: StorageModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isPlainObject(options)) {
      throw new StorageConfigurationError(
        "StorageModule.forRootAsync options must be a plain object.",
      );
    }
    if (typeof options.useFactory !== "function") {
      throw new StorageConfigurationError(
        "StorageModule.forRootAsync requires a useFactory function.",
      );
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new StorageConfigurationError("StorageModule.forRootAsync inject must be an array.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new StorageConfigurationError("StorageModule.forRootAsync imports must be an array.");
    }

    return {
      module: STORAGE_BASE_MODULE,
      rootToken: StorageManager,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: STORAGE_OPTIONS,
          inject: (options.inject ?? []) as readonly InjectionToken[],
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
