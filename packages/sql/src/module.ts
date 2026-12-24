import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ModuleInput,
  type Provider,
  type ProviderDependency,
  type ResolvedDependencies,
  type TypedToken,
} from "@sunxjs/core";
import { SQL } from "bun";
import { SqlConfigurationError } from "./errors.ts";
import { SqlManager } from "./manager.ts";
import { createAttachableTracedSql } from "./trace/index.ts";
import {
  DEFAULT_CONNECTION_NAME,
  type SqlModuleOptions,
  type SqlUrlOptions,
  type SqlModuleAsyncOptions,
  type NormalizedSqlConfig,
  isSqlOptionsObject,
  normalizeConnectionName,
  normalizeUrlAndOptions,
} from "./options.ts";
import { isArray, isBoolean, isFunc, isObject } from "@sunxjs/core/internal";

/** 默认 SQL 连接的 DI Token，解析结果为原生（或经追踪代理包裹且仍满足 `instanceof SQL`）的 `Bun.SQL` 实例。 */
export const Sql = createToken<SQL>("sunx:sql:default");

const DEFAULT_SQL_MANAGER = createToken<SqlManager>("sunx:sql:manager:default");
const SQL_BASE_MODULE = defineModule({ name: "SqlModule" });

const connectionTokens = new Map<string, TypedToken<SQL>>([[DEFAULT_CONNECTION_NAME, Sql]]);
const managerTokens = new Map<string, TypedToken<SqlManager>>([
  [DEFAULT_CONNECTION_NAME, DEFAULT_SQL_MANAGER],
]);

function createSqlManagerFromConfig(
  config: NormalizedSqlConfig,
  logger: Logger,
  eventBus: EventBus | undefined,
): SqlManager {
  const rawClient =
    config.url !== undefined
      ? config.sqlOptions !== undefined
        ? new SQL(
            config.url,
            config.sqlOptions as Exclude<SQL.Options, { url?: unknown; filename?: unknown }>,
          )
        : new SQL(config.url)
      : new SQL(config.sqlOptions);

  const traced = createAttachableTracedSql(rawClient, {
    name: config.name,
    observers: config.observers,
    sanitize: config.sanitize,
    maxStatementLength: config.maxStatementLength,
  });

  return new SqlManager({
    name: config.name,
    sql: traced.sql,
    verifyConnection: config.verifyConnection,
    closeTimeout: config.closeTimeout,
    logger: config.logger ?? logger,
    eventBus,
    attachObserver: traced.attachObserver,
  });
}

function getConnectionToken(name?: string): TypedToken<SQL> {
  const normalized = normalizeConnectionName(name);
  let token = connectionTokens.get(normalized);
  if (!token) {
    token = createToken<SQL>(`sunx:sql:${normalized}`);
    connectionTokens.set(normalized, token);
  }
  return token;
}

function getManagerToken(name?: string): TypedToken<SqlManager> {
  const normalized = normalizeConnectionName(name);
  let token = managerTokens.get(normalized);
  if (!token) {
    token = createToken<SqlManager>(`sunx:sql:manager:${normalized}`);
    managerTokens.set(normalized, token);
  }
  return token;
}

function buildDynamicModule(
  configToken: TypedToken<NormalizedSqlConfig>,
  connToken: TypedToken<SQL>,
  mgrToken: TypedToken<SqlManager>,
  configProvider: {
    readonly provide: TypedToken<NormalizedSqlConfig>;
    readonly useValue?: NormalizedSqlConfig;
    readonly inject?: readonly ProviderDependency[];
    readonly useFactory?: (
      ...deps: unknown[]
    ) => NormalizedSqlConfig | Promise<NormalizedSqlConfig>;
  },
  imports?: readonly ModuleInput[],
  global?: boolean,
): DynamicModule {
  const marker = class SqlModuleMarker {};
  Object.defineProperty(marker, "inject", { value: Object.freeze([]), enumerable: false });
  return {
    module: SQL_BASE_MODULE,
    rootToken: mgrToken,
    ...(global !== undefined ? { global } : {}),
    ...(imports ? { imports: [...imports] } : {}),
    providers: [
      { provide: marker, useClass: marker, eager: false },
      configProvider as Provider<NormalizedSqlConfig>,
      {
        provide: mgrToken,
        inject: [configToken, LOGGER, { token: EVENT_BUS, optional: true }],
        useFactory: (
          config: NormalizedSqlConfig,
          logger: Logger,
          eventBus: EventBus | undefined,
        ): SqlManager => createSqlManagerFromConfig(config, logger, eventBus),
      },
      {
        provide: connToken,
        inject: [mgrToken],
        useFactory: (manager: SqlManager): SQL => manager.sql,
      },
    ],
    exports: [connToken, mgrToken],
  };
}

/**
 * 基于 Bun 原生 `Bun.SQL` 的零封装数据库模块。
 * - 默认连接通过 `Sql` 注入；命名连接通过 `SqlModule.token(name)` 注入。
 * - 生命周期与健康检查句柄通过 `SqlModule.manager(name?)` 注入。
 * - 在 `onModuleInit` 阶段按需校验连通性（默认 `SELECT 1`），在销毁阶段调用 `sql.close({ timeout })`。
 */
export class SqlModule {
  /** 获取默认或命名连接的 `Bun.SQL` DI Token（同一名称总是返回同一稳定引用）。 */
  static token(name?: string): TypedToken<SQL> {
    return getConnectionToken(name);
  }

  /** 获取默认或命名连接的 `SqlManager` DI Token（用于健康检查 `check()` 与手动管理）。 */
  static manager(name?: string): TypedToken<SqlManager> {
    return getManagerToken(name);
  }

  /** 通过连接 URL 或完整配置对象注册 `Bun.SQL` 连接池。 */
  static forRoot(url: string | URL, options?: SqlUrlOptions): DynamicModule;
  static forRoot(options: SqlModuleOptions): DynamicModule;
  static forRoot(
    urlOrOptions: string | URL | SqlModuleOptions,
    options?: SqlUrlOptions,
  ): DynamicModule {
    const normalized = normalizeUrlAndOptions(urlOrOptions, options);
    const connToken = getConnectionToken(normalized.name);
    const mgrToken = getManagerToken(normalized.name);
    const configToken = createToken<NormalizedSqlConfig>(`sunx:sql:config:${normalized.name}`);
    const rawGlobal =
      isObject(urlOrOptions) && !(urlOrOptions instanceof URL)
        ? (urlOrOptions as { readonly global?: boolean }).global
        : options?.global;
    return buildDynamicModule(
      configToken,
      connToken,
      mgrToken,
      {
        provide: configToken,
        useValue: normalized,
      },
      undefined,
      rawGlobal,
    );
  }

  /** 从容器 Provider 异步构造连接 URL 或配置对象，在调用期与工厂解析期均执行快速校验。 */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: SqlModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isSqlOptionsObject(options)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync options must be a plain object.");
    }
    if (!isFunc(options.useFactory)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync requires a useFactory function.");
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync inject must be an array.");
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync imports must be an array.");
    }
    if (options.global !== undefined && !isBoolean(options.global)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync global must be a boolean.");
    }

    const name = normalizeConnectionName(options.name);
    const connToken = getConnectionToken(name);
    const mgrToken = getManagerToken(name);
    const configToken = createToken<NormalizedSqlConfig>(`sunx:sql:config:${name}`);
    return buildDynamicModule(
      configToken,
      connToken,
      mgrToken,
      {
        provide: configToken,
        inject: (options.inject ?? []) as readonly ProviderDependency[],
        useFactory: async (...dependencies: unknown[]) => {
          const resolved = await options.useFactory(...(dependencies as ResolvedDependencies<D>));
          return normalizeUrlAndOptions(resolved, undefined, name);
        },
      },
      options.imports,
      options.global,
    );
  }
}
