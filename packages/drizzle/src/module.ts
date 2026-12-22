import { isNonArrayObject } from "@sunxjs/core/internal";
import type { Database } from "bun:sqlite";
import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  MODULES,
  packageLogger,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ModuleInput,
  type ModuleRegistry,
  type OnModuleDestroy,
  type ProviderDependency,
  type ProviderLike,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { SQL } from "bun";
import { DrizzleConfigurationError } from "./errors.ts";
import { DRIZZLE_EVENTS } from "./events.ts";
import {
  DEFAULT_DRIZZLE_NAME,
  getDrizzleToken,
  getDrizzleTransactionHostToken,
  normalizeDrizzleName,
} from "./tokens.ts";
import { DrizzleTransactionHost } from "./transaction/host.ts";
import { installSqliteSyncTransactionGuard } from "./transaction/sqlite.ts";
import { transactionAware } from "./transaction/proxy.ts";
import {
  type DrizzleModuleOptions,
  type DrizzleOptionsFactory,
  type DrizzleModuleAsyncOptions,
  assertNoUnknownKeys,
  normalizeGlobalOption,
  validateSourceCount,
} from "./options.ts";
import {
  isBunSqliteDatabase,
  detectAdapter,
  openBunSqlClient,
  resolveDrizzleDriver,
  collectClients,
  closeClient,
  resolveSharedSqlClient,
} from "./connection.ts";
import { safeEmit, safeLog } from "./diagnostics.ts";

function buildDrizzleModule(
  connectionName: string,
  isGlobal: boolean,
  outerSql: boolean | string | undefined,
  optionsProvider: ProviderLike,
  imports: readonly ModuleInput[],
  extraProviders: readonly ProviderLike[],
): DynamicModule {
  const dbToken = getDrizzleToken(connectionName);
  const hostToken = getDrizzleTransactionHostToken(connectionName);
  const optionsToken = createToken<DrizzleModuleOptions>(`sunx:drizzle:options:${connectionName}`);
  const rawToken = createToken<{
    readonly host: DrizzleTransactionHost<any>;
    readonly wrappedDb: object;
    readonly clientsToClose: readonly (SQL | Database)[];
    readonly closeTimeout: number;
    readonly dialect: string;
  }>(`sunx:drizzle:state:${connectionName}`);
  const lifecycleToken = createToken<OnModuleDestroy>(`sunx:drizzle:lifecycle:${connectionName}`);

  const normalizedOptionsProvider = {
    ...(optionsProvider as object),
    provide: optionsToken,
  } as ProviderLike;

  const baseModule = defineModule({
    name:
      connectionName === DEFAULT_DRIZZLE_NAME
        ? "DrizzleModule"
        : `DrizzleModule(${connectionName})`,
  });

  const providers: ProviderLike[] = [
    ...extraProviders,
    normalizedOptionsProvider,
    {
      provide: rawToken,
      inject: [optionsToken, MODULES, LOGGER, EVENT_BUS] as const,
      useFactory: async (
        rawOpts: DrizzleModuleOptions,
        registry: ModuleRegistry,
        rootLogger: Logger,
        eventBus: EventBus,
      ) => {
        if (!isNonArrayObject(rawOpts)) {
          throw new DrizzleConfigurationError(
            `DrizzleModule("${connectionName}") options must be a plain object.`,
          );
        }
        assertNoUnknownKeys(
          rawOpts as unknown as Record<string, unknown>,
          `DrizzleModule("${connectionName}")`,
        );
        const merged: DrizzleModuleOptions =
          outerSql !== undefined ? { ...rawOpts, sql: outerSql } : rawOpts;
        validateSourceCount(merged, false);

        const closeTimeout = merged.closeTimeout ?? 5;
        const verifyConnection = merged.verifyConnection ?? true;
        const startedAt = Date.now();
        const logger = packageLogger(rootLogger, "drizzle");

        let client: SQL | Database | undefined;
        let sqlRefForBind: SQL | undefined;
        let ownedClient = false;
        let rawDb: object;
        let dialect = "unknown";
        let builtByModule = false;

        if (merged.db !== undefined) {
          rawDb = merged.db;
          const dbClient = (rawDb as { $client?: unknown }).$client;
          if (dbClient instanceof SQL) {
            dialect = detectAdapter(dbClient);
            sqlRefForBind = dbClient;
          } else if (isBunSqliteDatabase(dbClient)) {
            dialect = "bun-sqlite";
            client = dbClient;
          }
        } else {
          if (merged.sql !== undefined && merged.sql !== false) {
            const shared = await resolveSharedSqlClient(registry, merged.sql);
            client = shared.sqlRef;
            sqlRefForBind = shared.raw;
            ownedClient = false;
          } else if (merged.connection !== undefined) {
            const opened = openBunSqlClient(merged.connection);
            client = opened.client;
            sqlRefForBind = opened.client;
            ownedClient = true;
          } else {
            client = merged.client!;
            if (client instanceof SQL) sqlRefForBind = client;
            ownedClient = false;
          }

          if (ownedClient && verifyConnection && client instanceof SQL) {
            try {
              await client`SELECT 1`;
            } catch (cause) {
              await closeClient(client, closeTimeout).catch(() => {});
              throw new DrizzleConfigurationError(
                `Failed to verify Drizzle connection "${connectionName}".`,
                { cause },
              );
            }
          }

          const driver = await resolveDrizzleDriver(client, merged.drizzle);
          dialect = driver.dialect;

          const config: Record<string, unknown> = {
            ...merged.config,
            client,
            ...(merged.relations === undefined ? {} : { relations: merged.relations }),
            ...(merged.schema === undefined ? {} : { schema: merged.schema }),
            ...(merged.logger === undefined ? {} : { logger: merged.logger }),
            ...(merged.casing === undefined ? {} : { casing: merged.casing }),
          };

          try {
            rawDb = driver.fn(config);
            builtByModule = true;
          } catch (cause) {
            if (ownedClient) {
              await closeClient(client, closeTimeout).catch(() => {});
            }
            const hint =
              dialect === "sqlite"
                ? " Ensure the SQLite Bun.SQL client is created with `safeIntegers: true`."
                : "";
            throw new DrizzleConfigurationError(
              `Failed to initialize Drizzle database "${connectionName}".${hint}`,
              { cause },
            );
          }
        }

        // 模块构建的 bun:sqlite 数据库安装异步事务守卫；外部传入的 db 保持原样
        const sqliteClient = isBunSqliteDatabase(client)
          ? client
          : isBunSqliteDatabase((rawDb as { $client?: unknown }).$client)
            ? (rawDb as { $client: Database }).$client
            : undefined;
        if (builtByModule && sqliteClient) {
          installSqliteSyncTransactionGuard(rawDb, connectionName);
        }

        const host = new DrizzleTransactionHost(rawDb, connectionName, {
          ...(sqliteClient ? { sqliteClient } : {}),
          ...(merged.acquireTimeout === undefined ? {} : { acquireTimeout: merged.acquireTimeout }),
          logger,
          eventBus,
        });
        const wrappedDb = transactionAware(rawDb, host);

        // 若可用 @sunxjs/sql，绑定底层 Bun.SQL 句柄以便 unwrapSql(db)
        if (sqlRefForBind) {
          try {
            const sqlPkg = await import("@sunxjs/sql");
            sqlPkg.bindSqlHandle(wrappedDb, sqlRefForBind);
          } catch {
            /* @sunxjs/sql 未安装时跳过 */
          }
        }

        const shouldClose =
          merged.sql !== undefined && merged.sql !== false
            ? false
            : (merged.autoCloseConnection ?? ownedClient);
        const clientsToClose = shouldClose ? collectClients(rawDb, client) : [];

        safeLog(() =>
          logger.debug(`Drizzle database "${connectionName}" connected (${dialect}).`, {
            event: DRIZZLE_EVENTS.DatabaseConnected,
            connection: connectionName,
            dialect,
            durationMs: Date.now() - startedAt,
          }),
        );
        safeEmit(eventBus, DRIZZLE_EVENTS.DatabaseConnected, {
          connection: connectionName,
          dialect,
          durationMs: Date.now() - startedAt,
          timestamp: Date.now(),
        });

        return { host, wrappedDb, clientsToClose, closeTimeout, dialect };
      },
    },
    {
      provide: hostToken,
      inject: [rawToken] as const,
      useFactory: (state: { host: DrizzleTransactionHost<any> }) => state.host,
    },
    {
      provide: dbToken,
      inject: [rawToken] as const,
      useFactory: (state: { wrappedDb: object }) => state.wrappedDb,
    },
    {
      provide: lifecycleToken,
      inject: [rawToken, LOGGER, EVENT_BUS] as const,
      useFactory: (
        state: {
          readonly clientsToClose: readonly (SQL | Database)[];
          readonly closeTimeout: number;
          readonly dialect: string;
        },
        rootLogger: Logger,
        eventBus: EventBus,
      ): OnModuleDestroy => {
        const logger = packageLogger(rootLogger, "drizzle");
        return {
          async onModuleDestroy(): Promise<void> {
            if (state.clientsToClose.length === 0) return;
            for (const c of state.clientsToClose) {
              await closeClient(c, state.closeTimeout);
            }
            safeLog(() =>
              logger.debug(`Drizzle database "${connectionName}" closed.`, {
                event: DRIZZLE_EVENTS.DatabaseClosed,
                connection: connectionName,
                dialect: state.dialect,
              }),
            );
            safeEmit(eventBus, DRIZZLE_EVENTS.DatabaseClosed, {
              connection: connectionName,
              dialect: state.dialect,
              timestamp: Date.now(),
            });
          },
        };
      },
    },
  ];

  return {
    module: baseModule,
    global: isGlobal,
    rootToken: dbToken,
    imports: [...imports],
    providers,
    exports: [dbToken, hostToken],
  };
}

/**
 * `@sunxjs/core` 的 Drizzle ORM 1.0 集成模块。
 * - `forRoot()` 支持 `sql`、`connection`、`client`、`db` 四种数据源（互斥）；
 * - `forRootAsync()` 推荐使用 `useFactory`（`useClass` / `useExisting` 已弃用）；
 * - 默认 `global: true` 暴露导出 Token 给应用内各模块，可设 `global: false` 收紧可见性；
 * - 注入的数据库默认跟随 `@Transactional()` 与 `DrizzleTransactionHost.withTransaction()`。
 */
export class DrizzleModule {
  static forRoot(options: DrizzleModuleOptions): DynamicModule {
    if (!isNonArrayObject(options)) {
      throw new DrizzleConfigurationError(
        "DrizzleModule.forRoot() options must be a plain object.",
      );
    }
    assertNoUnknownKeys(options as unknown as Record<string, unknown>, "DrizzleModule.forRoot()");
    const isGlobal = normalizeGlobalOption(options.global, "DrizzleModule.forRoot()");
    validateSourceCount(options, false);
    const connectionName = normalizeDrizzleName(options.name);
    return buildDrizzleModule(
      connectionName,
      isGlobal,
      undefined,
      { provide: createToken("sunx:drizzle:placeholder"), useValue: options },
      [],
      [],
    );
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: DrizzleModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isNonArrayObject(options)) {
      throw new DrizzleConfigurationError(
        "DrizzleModule.forRootAsync() options must be a plain object.",
      );
    }
    const isGlobal = normalizeGlobalOption(options.global, "DrizzleModule.forRootAsync()");
    const connectionName = normalizeDrizzleName(options.name);
    const strategyCount =
      (options.useFactory !== undefined ? 1 : 0) +
      (options.useClass !== undefined ? 1 : 0) +
      (options.useExisting !== undefined ? 1 : 0);
    if (strategyCount !== 1) {
      throw new DrizzleConfigurationError(
        "DrizzleModule.forRootAsync() requires exactly one of useFactory, useClass, or useExisting.",
      );
    }

    const extraProviders: ProviderLike[] = [];
    let optionsProvider: ProviderLike;
    if (options.useFactory) {
      if (typeof options.useFactory !== "function") {
        throw new DrizzleConfigurationError(
          "DrizzleModule.forRootAsync() useFactory must be a function.",
        );
      }
      optionsProvider = {
        provide: createToken("sunx:drizzle:placeholder"),
        inject: (options.inject ?? []) as readonly ProviderDependency[],
        useFactory: async (...deps: unknown[]) =>
          await options.useFactory!(...(deps as ResolvedDependencies<D>)),
      };
    } else if (options.useClass) {
      extraProviders.push(options.useClass);
      optionsProvider = {
        provide: createToken("sunx:drizzle:placeholder"),
        inject: [options.useClass] as const,
        useFactory: (factory: DrizzleOptionsFactory) =>
          factory.createDrizzleOptions(connectionName),
      };
    } else {
      optionsProvider = {
        provide: createToken("sunx:drizzle:placeholder"),
        inject: [options.useExisting!] as const,
        useFactory: (factory: DrizzleOptionsFactory) =>
          factory.createDrizzleOptions(connectionName),
      };
    }

    return buildDrizzleModule(
      connectionName,
      isGlobal,
      options.sql,
      optionsProvider,
      options.imports ?? [],
      extraProviders,
    );
  }
}
