import { isNonArrayObject } from "@sunxjs/core/internal";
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
import { DataSource, EntityManager, type DataSourceOptions, type EntityTarget } from "typeorm";
import { flushEntityDecorators } from "./decorators/adapter.ts";
import { findDataSourceModule, registerDataSourceMarker } from "./di-decorators.ts";
import { TypeOrmConfigurationError, TypeOrmDataSourceNotFoundError } from "./errors.ts";
import { TYPEORM_EVENTS } from "./events.ts";
import { BunSqliteDriver } from "./sqlite-driver.ts";
import { getOrCreateSqliteCoordinator, isSqliteDataSource } from "./sqlite-turns.ts";
import {
  DEFAULT_DATA_SOURCE_NAME,
  getDataSourceToken,
  getEntityManagerToken,
  getRepositoryToken,
  getTransactionHostToken,
  normalizeDataSourceName,
} from "./tokens.ts";
import { TypeOrmTransactionHost } from "./transaction/host.ts";
import {
  type TypeOrmModuleExtraOptions,
  type TypeOrmModuleOptions,
  type TypeOrmDataSourceFactory,
  type TypeOrmOptionsFactory,
  type TypeOrmModuleAsyncOptions,
  validateExtraOptions,
} from "./options.ts";
import {
  featureMarkers,
  mergeEntities,
  collectFeatureEntities,
  createMarkerClass,
} from "./features.ts";
import { safeEmit, safeLog } from "./diagnostics.ts";
import { stripExtraOptions, applySqliteDriverDefault, initializeWithRetry } from "./connection.ts";

const DESTROY_HOOK_PREFIX = "sunx:typeorm:lifecycle:";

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
        if (!isNonArrayObject(rawOptions)) {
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
    if (!isNonArrayObject(options)) {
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
    if (!isNonArrayObject(options)) {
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
