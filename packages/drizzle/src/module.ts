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
  type InjectionToken,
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
import {
  DrizzleTransactionHost,
  installSqliteSyncTransactionGuard,
  transactionAware,
} from "./transaction.ts";

type ClassConstructor<T> = new (...args: never[]) => T;
type DrizzleFactoryFn = (options: Record<string, unknown>) => object;

export type DrizzleConnectionInput = string | URL | ({ readonly url?: string } & SQL.Options);

export interface DrizzleCommonOptions {
  /** 数据库名称（默认 `"default"`）。 */
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  /** 可选自定义 driver 的 `drizzle()` 函数（省略时按客户端自动选择）。 */
  readonly drizzle?: DrizzleFactoryFn;
  /** Drizzle 1.0 `defineRelations()` 关系定义。 */
  readonly relations?: unknown;
  /** Drizzle 0.45 兼容 schema 选项。 */
  readonly schema?: unknown;
  /** Drizzle logger（`true` 或 `{ logQuery(query, params) }`）。 */
  readonly logger?: boolean | { logQuery(query: string, params: unknown[]): void };
  /** 键名映射：`"snake_case"` 或 `"camelCase"`。 */
  readonly casing?: "snake_case" | "camelCase";
  /** 透传给 `drizzle()` 的其他选项。 */
  readonly config?: Readonly<Record<string, unknown>>;
  /** 停机时是否自动关闭客户端；`connection` 默认 `true`，`client`/`db` 默认 `false`，与 `sql` 互斥。 */
  readonly autoCloseConnection?: boolean;
  /** 关闭 `Bun.SQL` 客户端时等待在途查询的秒数，默认 `5`。 */
  readonly closeTimeout?: number;
  /** 对自有 `connection` 客户端在启动期执行 `SELECT 1`，默认 `true`。 */
  readonly verifyConnection?: boolean;
  /** `bun:sqlite` 单连接事务排队超时（毫秒），默认不限。 */
  readonly acquireTimeout?: number;
}

export interface DrizzleModuleOptions extends DrizzleCommonOptions {
  /** 复用 `@sunxjs/sql` 连接池：`true` / `"default"` 或自定义连接名。 */
  readonly sql?: boolean | string;
  /** 由本模块创建并托管的 `Bun.SQL` 连接 URL 或选项。 */
  readonly connection?: DrizzleConnectionInput;
  /** 外部借用的 `Bun.SQL` 或 `bun:sqlite` `Database` 客户端。 */
  readonly client?: SQL | Database;
  /** 外部借用的已构造 Drizzle 数据库实例（如 `withReplicas()`）。 */
  readonly db?: object;
}

export type DrizzleModuleFactoryOptions = Omit<DrizzleModuleOptions, "name" | "sql" | "global">;

/** @deprecated 请优先使用 `DrizzleModule.forRootAsync({ useFactory })`。 */
export interface DrizzleOptionsFactory {
  createDrizzleOptions(
    name: string,
  ): Promise<DrizzleModuleFactoryOptions> | DrizzleModuleFactoryOptions;
}

export interface DrizzleModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> {
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  readonly sql?: boolean | string;
  readonly imports?: readonly ModuleInput[];
  readonly inject?: D;
  readonly useFactory?: (
    ...dependencies: ResolvedDependencies<D>
  ) => Promise<DrizzleModuleFactoryOptions> | DrizzleModuleFactoryOptions;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useClass?: ClassConstructor<DrizzleOptionsFactory>;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useExisting?: InjectionToken<DrizzleOptionsFactory>;
}

const KNOWN_KEYS = new Set<string>([
  "name",
  "global",
  "sql",
  "connection",
  "client",
  "db",
  "drizzle",
  "relations",
  "schema",
  "logger",
  "casing",
  "config",
  "autoCloseConnection",
  "closeTimeout",
  "verifyConnection",
  "acquireTimeout",
]);

function assertNoUnknownKeys(options: Record<string, unknown>, context: string): void {
  for (const key of Object.keys(options)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new DrizzleConfigurationError(`Unknown option "${key}" in ${context}.`);
    }
  }
}

function normalizeGlobalOption(value: unknown, context: string): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean") {
    throw new DrizzleConfigurationError(`${context} option "global" must be a boolean.`);
  }
  return value;
}

function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBunSqliteDatabase(value: unknown): value is Database {
  if (!value || typeof value !== "object") return false;
  const c = value as { exec?: unknown; prepare?: unknown; query?: unknown; close?: unknown };
  return (
    !(value instanceof SQL) &&
    typeof c.exec === "function" &&
    typeof c.prepare === "function" &&
    typeof c.query === "function" &&
    typeof c.close === "function"
  );
}

function isSqliteUrl(url: string): boolean {
  return (
    url === ":memory:" ||
    url.startsWith("sqlite:") ||
    url.startsWith("file:") ||
    /\.(sqlite|sqlite3|db)(\?|$)/i.test(url)
  );
}

function detectAdapter(client: SQL): "postgres" | "mysql" | "sqlite" {
  const opts = (client as unknown as { options?: { adapter?: string } }).options;
  const adapter = opts?.adapter;
  if (adapter === "mysql" || adapter === "mariadb") return "mysql";
  if (adapter === "sqlite") return "sqlite";
  return "postgres";
}

function isSqliteConnectionInput(connection: DrizzleConnectionInput): boolean {
  if (typeof connection === "string") return isSqliteUrl(connection);
  if (connection instanceof URL)
    return connection.protocol === "sqlite:" || connection.protocol === "file:";
  const adapter = (connection as { adapter?: string }).adapter;
  if (adapter === "sqlite") return true;
  if (typeof connection.url === "string") return isSqliteUrl(connection.url);
  if (typeof (connection as { filename?: unknown }).filename === "string") return true;
  return false;
}

function openBunSqlClient(connection: DrizzleConnectionInput): { client: SQL; isSqlite: boolean } {
  const isSqlite = isSqliteConnectionInput(connection);
  if (typeof connection === "string" || connection instanceof URL) {
    const raw = connection.toString();
    if (isSqlite) {
      return { client: new SQL({ url: raw, safeIntegers: true }), isSqlite: true };
    }
    return { client: new SQL(raw), isSqlite: false };
  }
  const opts: SQL.Options =
    isSqlite && (connection as { safeIntegers?: boolean }).safeIntegers === undefined
      ? ({ ...connection, safeIntegers: true } as SQL.SQLiteOptions)
      : connection;
  return { client: new SQL(opts), isSqlite };
}

async function resolveDrizzleDriver(
  client: SQL | Database,
  override?: DrizzleFactoryFn,
): Promise<{ fn: DrizzleFactoryFn; dialect: string }> {
  if (override) {
    return {
      fn: override,
      dialect: isBunSqliteDatabase(client) ? "bun-sqlite" : detectAdapter(client),
    };
  }
  if (isBunSqliteDatabase(client)) {
    const mod = await import("drizzle-orm/bun-sqlite");
    return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "bun-sqlite" };
  }
  const adapter = detectAdapter(client);
  if (adapter === "mysql") {
    const mod = await import("drizzle-orm/bun-sql/mysql");
    return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "mysql" };
  }
  if (adapter === "sqlite") {
    const mod = await import("drizzle-orm/bun-sql/sqlite");
    return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "sqlite" };
  }
  const mod = await import("drizzle-orm/bun-sql/postgres");
  return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "postgres" };
}

function collectClients(db: object, primaryClient?: SQL | Database): Array<SQL | Database> {
  const clients: Array<SQL | Database> = [];
  const seen = new Set<unknown>();
  const add = (c: unknown) => {
    if (!c || typeof c !== "object" || seen.has(c)) return;
    if (c instanceof SQL || isBunSqliteDatabase(c)) {
      seen.add(c);
      clients.push(c);
    }
  };
  add(primaryClient);
  const rec = db as {
    $client?: unknown;
    $primary?: { $client?: unknown };
    $replicas?: readonly { $client?: unknown }[];
  };
  add(rec.$client);
  add(rec.$primary?.$client);
  if (Array.isArray(rec.$replicas)) {
    for (const replica of rec.$replicas) add(replica?.$client);
  }
  return clients;
}

async function closeClient(client: SQL | Database, timeoutSeconds: number): Promise<void> {
  if (client instanceof SQL) {
    await client.close({ timeout: timeoutSeconds });
  } else if (isBunSqliteDatabase(client)) {
    client.close();
  }
}

async function resolveSharedSqlClient(
  registry: ModuleRegistry,
  sqlOption: true | string,
): Promise<{ raw: SQL; sqlRef: SQL }> {
  const sqlName = sqlOption === true ? "default" : sqlOption;
  const sqlPkg = await import("@sunxjs/sql");
  const token = sqlPkg.SqlModule.token(sqlName);
  const visited = new Set<ModuleInput>();
  // 按全应用模块图定位对应 SqlModule 注册的 Token
  for (const descriptor of registry.classProviders()) {
    if (visited.has(descriptor.module)) continue;
    visited.add(descriptor.module);
    // 尝试解析可见的 SqlModule Token
    try {
      const ref = registry.module(descriptor.module);
      const client = await ref.resolve(token);
      if (client) {
        return { raw: sqlPkg.unwrapSql(client) ?? client, sqlRef: client };
      }
    } catch {
      /* 非该连接所属模块，继续寻找 */
    }
  }
  throw new DrizzleConfigurationError(
    `Could not locate @sunxjs/sql connection "${sqlName}" in this application. Import SqlModule.forRoot(${sqlName === "default" ? "..." : `{ name: "${sqlName}", ... }`}).`,
  );
}

function validateSourceCount(options: DrizzleModuleOptions, hasOuterSql: boolean): void {
  const hasSql = hasOuterSql || (options.sql !== undefined && options.sql !== false);
  const sources =
    (hasSql ? 1 : 0) +
    (options.connection !== undefined ? 1 : 0) +
    (options.client !== undefined ? 1 : 0) +
    (options.db !== undefined ? 1 : 0);
  if (sources !== 1) {
    throw new DrizzleConfigurationError(
      "DrizzleModule requires exactly one connection source: sql, connection, client, or db.",
    );
  }
  if (hasSql && options.autoCloseConnection === true) {
    throw new DrizzleConfigurationError(
      'autoCloseConnection: true cannot be used with "sql" (SqlModule owns the shared pool).',
    );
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
        if (!isPlainObject(rawOpts)) {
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
    if (!isPlainObject(options)) {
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
    if (!isPlainObject(options)) {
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
