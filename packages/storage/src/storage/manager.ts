import {
  packageLogger,
  type Disposable,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type { StorageDriver, StorageObserver } from "../contracts.ts";
import { StorageClosedError, StorageConfigurationError } from "../errors.ts";
import {
  isStorageDriver,
  normalizeObservers,
  normalizeStorageConfig,
  TELEMETRY_ATTACH,
  type StorageOptions,
} from "./config.ts";
import { Storage } from "./storage.ts";
import { isArray, isFunc, isString } from "@sunxjs/core/internal";

/** `StorageManager` 多磁盘配置选项；`default` 自动受限于已声明的磁盘名。 */
export interface StorageManagerOptions<Disks extends string = string> {
  /** 默认磁盘名称；仅配置单个磁盘或存在 `"default"` 磁盘时可省略。 */
  readonly default?: NoInfer<Disks>;
  /** 命名磁盘配置表，每项可为 `StorageOptions`、已构造的 `Storage` 实例或 `StorageDriver` 实例。 */
  readonly disks: Readonly<Record<Disks, StorageOptions | Storage | StorageDriver>>;
  /** 全局默认观测器（未显式配置观测器的磁盘自动继承）。 */
  readonly observer?: StorageObserver;
  /** 全局默认多观测器列表（与 `observer` 合并，未显式配置观测器的磁盘自动继承）。 */
  readonly observers?: readonly StorageObserver[];
  /** 全局默认 Logger（未显式配置 Logger 的磁盘自动继承）。 */
  readonly logger?: Logger;
}

/**
 * 多磁盘存储注册表：管理默认磁盘与多个命名磁盘（如 `avatars`、`exports`、`temp`），
 * 并随应用生命周期幂等释放由管理器创建的磁盘资源。
 */
export class StorageManager<Disks extends string = string>
  implements OnApplicationShutdown, OnModuleDestroy, Disposable, AsyncDisposable
{
  readonly #defaultName: Disks;
  readonly #disks = new Map<string, Storage>();
  readonly #ownedDisks = new Set<Storage>();
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: StorageManagerOptions<Disks>) {
    if (
      !options ||
      typeof options !== "object" ||
      !options.disks ||
      typeof options.disks !== "object"
    ) {
      throw new StorageConfigurationError("StorageManager requires a non-empty disks map.");
    }

    if (
      "defaultDisk" in options &&
      (options as { defaultDisk?: unknown }).defaultDisk !== undefined
    ) {
      throw new StorageConfigurationError(
        'Unknown option "defaultDisk" in StorageManagerOptions. Use "default" instead.',
      );
    }

    const entries = Object.entries(options.disks) as [
      string,
      StorageOptions | Storage | StorageDriver,
    ][];
    if (entries.length === 0) {
      throw new StorageConfigurationError("StorageManager requires at least one disk.");
    }

    const baseLogger = options.logger;
    // 统一在管理器层包裹一次 package: "storage"，避免多磁盘重复调用 child() 或双重包裹。
    const scopedBaseLogger =
      baseLogger === undefined ? undefined : packageLogger(baseLogger, "storage");
    const baseObservers = normalizeObservers(options.observer, options.observers);

    for (const [rawName, diskConfig] of entries) {
      const name = rawName.trim();
      if (name.length === 0 || name !== rawName) {
        throw new StorageConfigurationError(`Invalid storage disk name "${rawName}".`);
      }
      if (diskConfig instanceof Storage) {
        this.#disks.set(name, diskConfig);
      } else if (isStorageDriver(diskConfig)) {
        const storage = new Storage(
          normalizeStorageConfig({ driver: diskConfig }, scopedBaseLogger, baseObservers),
        );
        this.#disks.set(name, storage);
        this.#ownedDisks.add(storage);
      } else {
        if (typeof diskConfig !== "object" || diskConfig === null) {
          throw new StorageConfigurationError(`Storage disk "${name}" options must be an object.`);
        }
        const preScopedLogger =
          diskConfig.logger === undefined || diskConfig.logger === baseLogger
            ? scopedBaseLogger
            : undefined;
        const preNormalizedObservers =
          diskConfig.observer === undefined && diskConfig.observers === undefined
            ? baseObservers
            : undefined;
        const storage = new Storage(
          normalizeStorageConfig(diskConfig, preScopedLogger, preNormalizedObservers),
        );
        this.#disks.set(name, storage);
        this.#ownedDisks.add(storage);
      }
    }

    let resolvedDefault: string;
    if (options.default !== undefined) {
      if (!isString(options.default) || !this.#disks.has(options.default)) {
        throw new StorageConfigurationError(
          `Default storage disk "${String(options.default)}" is not defined in disks.`,
        );
      }
      resolvedDefault = options.default;
    } else if (this.#disks.has("default")) {
      resolvedDefault = "default";
    } else if (this.#disks.size === 1) {
      resolvedDefault = entries[0]![0];
    } else {
      throw new StorageConfigurationError(
        'StorageManager requires an explicit "default" disk name when multiple disks are configured.',
      );
    }

    this.#defaultName = resolvedDefault as Disks;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期向所有注册磁盘按需挂载 `StorageObserver`。 */
  [TELEMETRY_ATTACH](observer: StorageObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      isArray(observer) ||
      !isFunc(observer.onOperation)
    ) {
      throw new StorageConfigurationError("Storage observer must implement onOperation().");
    }
    for (const storage of this.#disks.values()) {
      storage[TELEMETRY_ATTACH](observer);
    }
  }

  /** 默认磁盘名称。 */
  get defaultName(): Disks {
    return this.#defaultName;
  }

  /** 管理器是否已关闭。 */
  get closed(): boolean {
    return this.#closed;
  }

  /** 返回默认磁盘实例；管理器关闭后访问抛出 `StorageClosedError`。 */
  get default(): Storage {
    return this.disk(this.#defaultName);
  }

  /** 按名称获取磁盘实例；省略名称时返回默认磁盘。 */
  disk(name?: Disks): Storage {
    if (this.#closed) {
      throw new StorageClosedError("StorageManager is closed.");
    }
    const targetName = name ?? this.#defaultName;
    const storage = this.#disks.get(targetName);
    if (!storage) {
      throw new StorageConfigurationError(`Storage disk "${targetName}" is not registered.`);
    }
    return storage;
  }

  /** 判断指定名称的磁盘是否已注册。 */
  has(name: string): name is Disks {
    return this.#disks.has(name);
  }

  /** 返回所有已注册磁盘名称的冻结列表。 */
  names(): readonly Disks[] {
    return Object.freeze(Array.from(this.#disks.keys()) as Disks[]);
  }

  /** 幂等关闭所有由本管理器创建的磁盘；外部传入的 `Storage` 实例不代为关闭。 */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#closing = (async () => {
      const errors: unknown[] = [];
      for (const storage of this.#ownedDisks) {
        try {
          await storage.close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Errors while closing storage manager disks.");
      }
    })();
    return this.#closing;
  }

  /** Core 生命周期：应用停止时关闭受管磁盘。 */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  /** Core 生命周期：模块销毁时兜底关闭受管磁盘。 */
  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  /** Core `Disposable` 契约。 */
  dispose(): Promise<void> {
    return this.close();
  }

  /** 标准 `AsyncDisposable` 契约：支持 `await using` 自动关闭受管磁盘。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

Object.defineProperty(StorageManager.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "storage",
  enumerable: false,
});

/** 创建多磁盘 `StorageManager` 实例；自动推导磁盘名称字面量联合类型。 */
export function createStorageManager<const Disks extends string>(
  options: StorageManagerOptions<Disks>,
): StorageManager<Disks> {
  return new StorageManager(options);
}
