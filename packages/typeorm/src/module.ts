import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  MODULES,
  packageLogger,
  type DynamicModule,
  type EventBus,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type ModuleRegistry,
  type OnModuleDestroy,
  type ProviderDependency,
  type ProviderLike,
  type ResolvedDependencies,
} from "@sunxjs/core";

type ClassConstructor<T> = new (...args: never[]) => T;
import { DataSource, EntityManager, type DataSourceOptions, type EntityTarget } from "typeorm";
import { flushEntityDecorators } from "./decorators.ts";
import { findDataSourceModule, registerDataSourceMarker } from "./di-decorators.ts";
import {
  TypeOrmConfigurationError,
  TypeOrmDataSourceNotFoundError,
  TypeOrmInitializationError,
} from "./errors.ts";
import { TYPEORM_EVENTS } from "./events.ts";
import { BunSqliteDriver } from "./sqlite-driver.ts";
import {
  DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS,
  getOrCreateSqliteCoordinator,
  isSqliteDataSource,
} from "./sqlite-turns.ts";
import {
  DEFAULT_DATA_SOURCE_NAME,
  getDataSourceToken,
  getEntityManagerToken,
  getRepositoryToken,
  getTransactionHostToken,
  normalizeDataSourceName,
} from "./tokens.ts";
import { TypeOrmTransactionHost } from "./transaction.ts";

/** `TypeOrmModule.forRoot()` 在标准 TypeORM `DataSourceOptions` 基础上扩展的模块选项。 */
export interface TypeOrmModuleExtraOptions {
  /** 数据源名称（多数据源时必填不同名称），默认 `"default"`。 */
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  /** 是否自动收集当前应用导入的 `TypeOrmModule.forFeature()` 实体，默认 `false`。 */
  readonly autoLoadEntities?: boolean;
  /** 启动期 `initialize()` 失败后的重试次数，默认 `0`。 */
  readonly retryAttempts?: number;
  /** 重试间隔（毫秒），默认 `3000`。 */
  readonly retryDelay?: number;
  /** 为 `true` 时只构建 `DataSource` 实例而不自动调用 `initialize()`，默认 `false`。 */
  readonly manualInitialization?: boolean;
  /** SQLite 单连接排队等待上限（毫秒），默认 `30000`（传 `Infinity` 表示不限）。 */
  readonly acquireTimeout?: number;
}

export type TypeOrmModuleOptions = DataSourceOptions & TypeOrmModuleExtraOptions;

export type TypeOrmDataSourceFactory = (
  options: DataSourceOptions,
) => Promise<DataSource> | DataSource;

/** @deprecated 请优先使用 `TypeOrmModule.forRootAsync({ useFactory })`。 */
export interface TypeOrmOptionsFactory {
  createTypeOrmOptions(name: string): Promise<TypeOrmModuleOptions> | TypeOrmModuleOptions;
}

export interface TypeOrmModuleAsyncOptions<
  D extends readonly ProviderDependency[] = readonly [],
> extends TypeOrmModuleExtraOptions {
  readonly imports?: readonly ModuleInput[];
  readonly inject?: D;
  readonly useFactory?: (
    ...dependencies: ResolvedDependencies<D>
  ) => Promise<TypeOrmModuleOptions> | TypeOrmModuleOptions;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useClass?: ClassConstructor<TypeOrmOptionsFactory>;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useExisting?: InjectionToken<TypeOrmOptionsFactory>;
  readonly dataSourceFactory?: TypeOrmDataSourceFactory;
}

const featureMarkers = new WeakMap<
  Function,
  { readonly dataSource: string; readonly entities: readonly EntityTarget<any>[] }
>();

const DESTROY_HOOK_PREFIX = "sunx:typeorm:lifecycle:";

function isRecord(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateExtraOptions(options: TypeOrmModuleExtraOptions): void {
  if (options.global !== undefined && typeof options.global !== "boolean") {
    throw new TypeOrmConfigurationError('option "global" must be a boolean.');
  }
  if (options.retryAttempts !== undefined) {
    if (!Number.isInteger(options.retryAttempts) || options.retryAttempts < 0) {
      throw new TypeOrmConfigurationError("retryAttempts must be a non-negative integer.");
    }
  }
  if (options.retryDelay !== undefined) {
    if (!Number.isFinite(options.retryDelay) || options.retryDelay < 0) {
      throw new TypeOrmConfigurationError("retryDelay must be a non-negative finite number.");
    }
  }
  if (options.acquireTimeout !== undefined) {
    if (
      typeof options.acquireTimeout !== "number" ||
      Number.isNaN(options.acquireTimeout) ||
      options.acquireTimeout <= 0
    ) {
      throw new TypeOrmConfigurationError(
        "acquireTimeout must be a positive number (or Infinity).",
      );
    }
  }
}

function safeEmit(eventBus: EventBus, event: string, payload: Record<string, unknown>): void {
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(event, Object.freeze(payload));
  } catch {
    /* 事件旁路异常隔离 */
  }
}

function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 日志旁路异常隔离 */
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function mergeEntities(
  configured: DataSourceOptions["entities"],
  discovered: readonly EntityTarget<any>[],
): DataSourceOptions["entities"] {
  if (discovered.length === 0) return configured;
  const list: any[] = [];
  const seen = new Set<unknown>();
  const add = (item: unknown) => {
    if (seen.has(item)) return;
    seen.add(item);
    list.push(item);
  };
  if (Array.isArray(configured)) {
    for (const item of configured) add(item);
  } else if (configured && typeof configured === "object") {
    for (const item of Object.values(configured)) add(item);
  }
  for (const item of discovered) add(item);
  return list;
}

function collectFeatureEntities(
  registry: ModuleRegistry,
  dataSourceName: string,
): readonly EntityTarget<any>[] {
  const entities: EntityTarget<any>[] = [];
  const seen = new Set<unknown>();
  for (const descriptor of registry.classProviders()) {
    const marker = featureMarkers.get(descriptor.ctor);
    if (!marker || marker.dataSource !== dataSourceName) continue;
    for (const entity of marker.entities) {
      if (seen.has(entity)) continue;
      seen.add(entity);
      entities.push(entity);
    }
  }
  return entities;
}

function stripExtraOptions(options: TypeOrmModuleOptions): {
  readonly dsOptions: DataSourceOptions;
  readonly extra: Required<
    Pick<
      TypeOrmModuleExtraOptions,
      | "name"
      | "global"
      | "autoLoadEntities"
      | "retryAttempts"
      | "retryDelay"
      | "manualInitialization"
      | "acquireTimeout"
    >
  >;
} {
  const {
    name,
    global,
    autoLoadEntities,
    retryAttempts,
    retryDelay,
    manualInitialization,
    acquireTimeout,
    ...rest
  } = options;
  validateExtraOptions(options);
  return {
    dsOptions: rest as DataSourceOptions,
    extra: {
      name: normalizeDataSourceName(name),
      global: global ?? true,
      autoLoadEntities: autoLoadEntities === true,
      retryAttempts: retryAttempts ?? 0,
      retryDelay: retryDelay ?? 3_000,
      manualInitialization: manualInitialization === true,
      acquireTimeout: acquireTimeout ?? DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS,
    },
  };
}

function applySqliteDriverDefault(options: DataSourceOptions): DataSourceOptions {
  if (options.type === "better-sqlite3" && !(options as { driver?: unknown }).driver) {
    return { ...options, driver: BunSqliteDriver } as DataSourceOptions;
  }
  return options;
}

function createMarkerClass(label: string): ClassConstructor<object> {
  const Marker = class {};
  Object.defineProperty(Marker, "name", { value: label });
  Object.defineProperty(Marker, "inject", { value: Object.freeze([]), enumerable: false });
  return Marker as ClassConstructor<object>;
}

async function initializeWithRetry(
  dataSource: DataSource,
  name: string,
  extra: { readonly retryAttempts: number; readonly retryDelay: number },
  logger: Logger,
  eventBus: EventBus,
): Promise<void> {
  const maxAttempts = extra.retryAttempts + 1;
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await dataSource.initialize();
      const durationMs = Date.now() - startedAt;
      safeLog(() =>
        logger.debug(`TypeORM DataSource "${name}" initialized.`, {
          event: TYPEORM_EVENTS.DataSourceInitialized,
          dataSource: name,
          type: dataSource.options.type,
          attempts: attempt,
          durationMs,
        }),
      );
      safeEmit(eventBus, TYPEORM_EVENTS.DataSourceInitialized, {
        dataSource: name,
        type: dataSource.options.type,
        attempts: attempt,
        durationMs,
        timestamp: Date.now(),
      });
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const message = error instanceof Error ? error.message : String(error);
        safeLog(() =>
          logger.warn(
            `TypeORM DataSource "${name}" initialization failed (attempt ${attempt}/${maxAttempts}); retrying in ${extra.retryDelay}ms.`,
            {
              event: TYPEORM_EVENTS.DataSourceRetryFailed,
              dataSource: name,
              type: dataSource.options.type,
              attempt,
              maxAttempts,
              retryDelayMs: extra.retryDelay,
              error: message,
            },
          ),
        );
        safeEmit(eventBus, TYPEORM_EVENTS.DataSourceRetryFailed, {
          dataSource: name,
          type: dataSource.options.type,
          attempt,
          maxAttempts,
          retryDelayMs: extra.retryDelay,
          message,
          timestamp: Date.now(),
        });
        await sleep(extra.retryDelay);
      }
    }
  }

  // 若底层驱动在失败前已部分打开连接，尽力清理
  if (dataSource.isInitialized) {
    try {
      await dataSource.destroy();
    } catch {
      /* 保留原始初始化错误 */
    }
  }

  throw new TypeOrmInitializationError(name, maxAttempts, undefined, { cause: lastError });
}

function buildDataSourceModule(
  dataSourceName: string,
  optionsProvider: ProviderLike,
  imports: readonly ModuleInput[],
  extraProviders: readonly ProviderLike[],
  outerExtra: TypeOrmModuleExtraOptions,
  dataSourceFactory?: TypeOrmDataSourceFactory,
): DynamicModule {
  const dsToken = getDataSourceToken(dataSourceName);
  const emToken = getEntityManagerToken(dataSourceName);
  const hostToken = getTransactionHostToken(dataSourceName);
  const optionsToken = createToken<TypeOrmModuleOptions>(`sunx:typeorm:options:${dataSourceName}`);
  const lifecycleToken = createToken<OnModuleDestroy>(`${DESTROY_HOOK_PREFIX}${dataSourceName}`);

  const marker = createMarkerClass(`TypeOrmDataSourceMarker(${dataSourceName})`);
  registerDataSourceMarker(marker, dataSourceName);

  const normalizedOptionsProvider = {
    ...(optionsProvider as object),
    provide: optionsToken,
  } as ProviderLike;

  const baseModule = defineModule({
    name:
      dataSourceName === DEFAULT_DATA_SOURCE_NAME
        ? "TypeOrmModule"
        : `TypeOrmModule(${dataSourceName})`,
  });

  const providers: ProviderLike[] = [
    { provide: marker, useClass: marker, eager: false },
    ...extraProviders,
    normalizedOptionsProvider,
    {
      provide: dsToken,
      inject: [optionsToken, MODULES, LOGGER, EVENT_BUS] as const,
      useFactory: async (
        rawOptions: TypeOrmModuleOptions,
        registry: ModuleRegistry,
        rootLogger: Logger,
        eventBus: EventBus,
      ): Promise<DataSource> => {
        if (!isRecord(rawOptions)) {
          throw new TypeOrmConfigurationError(
            `TypeOrmModule("${dataSourceName}") options must be an object.`,
          );
        }
        const mergedInput: TypeOrmModuleOptions = {
          ...outerExtra,
          ...rawOptions,
          name: dataSourceName,
        };
        const { dsOptions, extra } = stripExtraOptions(mergedInput);

        // 若启用 autoLoadEntities，自动收集本应用内所有对应数据源的 forFeature() 实体
        const discovered = extra.autoLoadEntities
          ? collectFeatureEntities(registry, dataSourceName)
          : [];
        const withEntities: DataSourceOptions = extra.autoLoadEntities
          ? ({
              ...dsOptions,
              entities: mergeEntities(dsOptions.entities, discovered),
            } as DataSourceOptions)
          : dsOptions;

        // 冲刷所有显式传入及自动发现的实体类（含未装饰基类）的 Stage 3 装饰器元数据
        if (Array.isArray(withEntities.entities)) {
          for (const entity of withEntities.entities) {
            if (typeof entity === "function") flushEntityDecorators(entity);
          }
        } else if (withEntities.entities && typeof withEntities.entities === "object") {
          for (const entity of Object.values(withEntities.entities)) {
            if (typeof entity === "function") flushEntityDecorators(entity);
          }
        }

        const finalOptions = applySqliteDriverDefault(withEntities);

        // SQLite 单连接驱动：若配置了 key 则在构造前快速失败（不写入明文库）
        if (
          finalOptions.type === "better-sqlite3" &&
          finalOptions.driver === BunSqliteDriver &&
          finalOptions.key
        ) {
          throw new TypeOrmConfigurationError(
            `SQLCipher encryption ("key" option) is not supported by BunSqliteDriver on DataSource "${dataSourceName}".`,
          );
        }

        const dataSource = dataSourceFactory
          ? await dataSourceFactory(finalOptions)
          : new DataSource(finalOptions);

        const logger = packageLogger(rootLogger, "typeorm");

        // 在 initialize() 前挂载 SQLite 协调器（若已存在则跨 rebuild 复用）
        const isSqlite = isSqliteDataSource(dataSource);
        const coordinator = isSqlite
          ? getOrCreateSqliteCoordinator(dataSource, dataSourceName, extra.acquireTimeout)
          : undefined;
        if (coordinator) coordinator.attach(dataSource);

        if (!extra.manualInitialization) {
          await initializeWithRetry(dataSource, dataSourceName, extra, logger, eventBus);
          if (coordinator) coordinator.attach(dataSource);
        }

        return dataSource;
      },
    },
    {
      provide: emToken,
      inject: [dsToken] as const,
      useFactory: (dataSource: DataSource): EntityManager => dataSource.manager,
    },
    {
      provide: hostToken,
      inject: [dsToken, LOGGER, EVENT_BUS] as const,
      useFactory: (
        dataSource: DataSource,
        rootLogger: Logger,
        eventBus: EventBus,
      ): TypeOrmTransactionHost =>
        new TypeOrmTransactionHost(dataSource, dataSourceName, {
          logger: packageLogger(rootLogger, "typeorm"),
          eventBus,
        }),
    },
    {
      // 生命周期销毁钩子：在应用 stop/close 及 init 失败回滚时自动销毁已初始化的 DataSource
      provide: lifecycleToken,
      inject: [dsToken, hostToken, LOGGER, EVENT_BUS] as const,
      useFactory: (
        dataSource: DataSource,
        host: TypeOrmTransactionHost,
        rootLogger: Logger,
        eventBus: EventBus,
      ): OnModuleDestroy => {
        const logger = packageLogger(rootLogger, "typeorm");
        return {
          async onModuleDestroy(): Promise<void> {
            host.clearRepositoryCache();
            if (!dataSource.isInitialized) return;
            await dataSource.destroy();
            safeLog(() =>
              logger.debug(`TypeORM DataSource "${dataSourceName}" destroyed.`, {
                event: TYPEORM_EVENTS.DataSourceDestroyed,
                dataSource: dataSourceName,
                type: dataSource.options.type,
              }),
            );
            safeEmit(eventBus, TYPEORM_EVENTS.DataSourceDestroyed, {
              dataSource: dataSourceName,
              type: dataSource.options.type,
              timestamp: Date.now(),
            });
          },
        };
      },
    },
  ];

  const exportsList: InjectionToken[] = [dsToken, emToken, hostToken];
  if (dataSourceName === DEFAULT_DATA_SOURCE_NAME) {
    providers.push(
      { provide: DataSource, useAlias: dsToken },
      { provide: EntityManager, useAlias: emToken },
      { provide: TypeOrmTransactionHost, useAlias: hostToken },
    );
    exportsList.push(DataSource, EntityManager, TypeOrmTransactionHost);
  }

  return {
    module: baseModule,
    global: outerExtra.global ?? true,
    rootToken: dsToken,
    imports: [...imports],
    providers,
    exports: exportsList,
  };
}

/**
 * `@sunxjs/core` 的 TypeORM 集成模块：
 * - `TypeOrmModule.forRoot(options)`：构建并初始化 `DataSource`，停机自动销毁；
 * - `TypeOrmModule.forRootAsync(options)`：推荐使用 `useFactory`（`useClass` / `useExisting` 已弃用）；
 * - 默认 `global: true` 暴露导出 Token 给应用内各模块，可设 `global: false` 收紧可见性；
 * - `TypeOrmModule.forFeature(entities, name?)`：为特性模块注册事务感知 `Repository` 并配合 `autoLoadEntities`。
 */
export class TypeOrmModule {
  static forRoot(options: TypeOrmModuleOptions): DynamicModule {
    if (!isRecord(options)) {
      throw new TypeOrmConfigurationError("TypeOrmModule.forRoot() options must be an object.");
    }
    const { extra } = stripExtraOptions(options);
    return buildDataSourceModule(
      extra.name,
      { provide: createToken("sunx:typeorm:placeholder"), useValue: options },
      [],
      [],
      extra,
    );
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: TypeOrmModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options)) {
      throw new TypeOrmConfigurationError(
        "TypeOrmModule.forRootAsync() options must be an object.",
      );
    }
    validateExtraOptions(options);
    const dataSourceName = normalizeDataSourceName(options.name);
    const strategyCount =
      (options.useFactory !== undefined ? 1 : 0) +
      (options.useClass !== undefined ? 1 : 0) +
      (options.useExisting !== undefined ? 1 : 0);
    if (strategyCount !== 1) {
      throw new TypeOrmConfigurationError(
        "TypeOrmModule.forRootAsync() requires exactly one of useFactory, useClass, or useExisting.",
      );
    }

    const extraProviders: ProviderLike[] = [];
    let optionsProvider: ProviderLike;
    if (options.useFactory) {
      if (typeof options.useFactory !== "function") {
        throw new TypeOrmConfigurationError(
          "TypeOrmModule.forRootAsync() useFactory must be a function.",
        );
      }
      optionsProvider = {
        provide: createToken("sunx:typeorm:placeholder"),
        inject: (options.inject ?? []) as readonly ProviderDependency[],
        useFactory: async (...deps: unknown[]) =>
          await options.useFactory!(...(deps as ResolvedDependencies<D>)),
      };
    } else if (options.useClass) {
      const factoryToken = options.useClass;
      extraProviders.push(factoryToken);
      optionsProvider = {
        provide: createToken("sunx:typeorm:placeholder"),
        inject: [factoryToken] as const,
        useFactory: (factory: TypeOrmOptionsFactory) =>
          factory.createTypeOrmOptions(dataSourceName),
      };
    } else {
      optionsProvider = {
        provide: createToken("sunx:typeorm:placeholder"),
        inject: [options.useExisting!] as const,
        useFactory: (factory: TypeOrmOptionsFactory) =>
          factory.createTypeOrmOptions(dataSourceName),
      };
    }

    const outerExtra: TypeOrmModuleExtraOptions = {
      name: dataSourceName,
      global: options.global ?? true,
      autoLoadEntities: options.autoLoadEntities,
      retryAttempts: options.retryAttempts,
      retryDelay: options.retryDelay,
      manualInitialization: options.manualInitialization,
      acquireTimeout: options.acquireTimeout,
    };

    return buildDataSourceModule(
      dataSourceName,
      optionsProvider,
      options.imports ?? [],
      extraProviders,
      outerExtra,
      options.dataSourceFactory,
    );
  }

  /**
   * 为特性模块注册指定实体的事务感知 `Repository`（树实体自动返回 `TreeRepository`）。
   * 若根数据源开启了 `autoLoadEntities: true`，此处的实体会被自动并入对应 `DataSource`。
   */
  static forFeature(
    entities: readonly EntityTarget<any>[],
    dataSource: string = DEFAULT_DATA_SOURCE_NAME,
  ): DynamicModule {
    if (!Array.isArray(entities)) {
      throw new TypeOrmConfigurationError("TypeOrmModule.forFeature() requires an entities array.");
    }
    const dataSourceName = normalizeDataSourceName(dataSource);
    const frozenEntities = Object.freeze([...entities]);
    const marker = createMarkerClass(`TypeOrmFeatureMarker(${dataSourceName})`);
    featureMarkers.set(marker, { dataSource: dataSourceName, entities: frozenEntities });

    const providers: ProviderLike[] = [{ provide: marker, useClass: marker, eager: false }];
    const exportsList: InjectionToken[] = [];
    const seenTokens = new Set<InjectionToken>();

    for (const entity of frozenEntities) {
      if (typeof entity === "function") flushEntityDecorators(entity);
      const token = getRepositoryToken(entity, dataSourceName);
      if (seenTokens.has(token)) continue;
      seenTokens.add(token);

      providers.push({
        provide: token,
        inject: [MODULES] as const,
        useFactory: async (registry: ModuleRegistry) => {
          const dsModule = findDataSourceModule(registry, dataSourceName);
          if (!dsModule) {
            throw new TypeOrmDataSourceNotFoundError(dataSourceName);
          }
          const host = await registry
            .module(dsModule)
            .resolve(getTransactionHostToken(dataSourceName));
          return host.getRepository(entity);
        },
      });
      exportsList.push(token);
    }

    return {
      module: defineModule({ name: `TypeOrmFeatureModule(${dataSourceName})` }),
      providers,
      exports: exportsList,
    };
  }
}
