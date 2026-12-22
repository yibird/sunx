import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  type AsyncModuleConfig,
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
import { isRecord } from "@sunxjs/core/internal";
import { SqlConfigurationError } from "./errors.ts";
import { DEFAULT_SQL_CLOSE_TIMEOUT, SqlManager } from "./manager.ts";
import { createAttachableTracedSql, normalizeSqlObservers, type SqlObserver } from "./trace.ts";

const DEFAULT_CONNECTION_NAME = "default";

/** 默认 SQL 连接的 DI Token，解析结果为原生（或经追踪代理包裹且仍满足 `instanceof SQL`）的 `Bun.SQL` 实例。 */
export const Sql = createToken<SQL>("sunx:sql:default");

const DEFAULT_SQL_MANAGER = createToken<SqlManager>("sunx:sql:manager:default");
const SQL_BASE_MODULE = defineModule({ name: "SqlModule" });

const connectionTokens = new Map<string, TypedToken<SQL>>([[DEFAULT_CONNECTION_NAME, Sql]]);
const managerTokens = new Map<string, TypedToken<SqlManager>>([
  [DEFAULT_CONNECTION_NAME, DEFAULT_SQL_MANAGER],
]);

/** Sunx `SqlModule` 在 `Bun.SQL.Options` 之上扩展的模块级选项。 */
export interface SqlExtraOptions {
  /** 连接名称；省略或 `"default"` 时注册到默认 `Sql` Token，否则注册到 `SqlModule.token(name)`。 */
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
  /** 启动期（`onModuleInit`）是否执行 `SELECT 1` 验证连通性，默认 `true`。 */
  readonly verifyConnection?: boolean;
  /** 优雅关闭等待毫秒数（调用 Bun `sql.close({ timeout })` 时换算为秒），默认 `5_000`。 */
  readonly closeTimeout?: number;
  /** 可选自定义 Core Logger；未提供时使用容器 `LOGGER`。 */
  readonly logger?: Logger;
  /** 单个 SQL 观测钩子；未配置任何观测器时不包裹代理，零额外开销。 */
  readonly observer?: SqlObserver;
  /** 多个 SQL 观测钩子（与 `observer` 合并按顺序触发）。 */
  readonly observers?: readonly SqlObserver[];
  /** 自定义 SQL 脱敏函数（默认使用内置 `sanitizeSql()`）。 */
  readonly sanitize?: (sql: string) => string;
  /** 默认脱敏语句最大长度，默认 `1024`。 */
  readonly maxStatementLength?: number;
}

/** `SqlModule.forRoot(options)` 接受的对象配置（包含 Bun 原生 SQLite / Postgres / MySQL 选项与模块选项）。 */
export type SqlModuleOptions =
  (SQL.SQLiteOptions & SqlExtraOptions) | (SQL.PostgresOrMySQLOptions & SqlExtraOptions);

/** `SqlModule.forRoot(url, options)` 接受的附加配置（不包含 `url` / `filename`）。 */
export type SqlUrlOptions =
  | (Omit<SQL.SQLiteOptions, "url" | "filename"> & SqlExtraOptions)
  | (Omit<SQL.PostgresOrMySQLOptions, "url"> & SqlExtraOptions);

/** `SqlModule.forRootAsync()` 异步配置；`name` 需在模块装配期确定以生成稳定的 DI Token。 */
export type SqlModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<string | URL | SqlModuleOptions, D> & {
    /** 连接名称；省略或 `"default"` 表示默认连接。 */
    readonly name?: string;
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

const EXTRA_OPTION_KEYS = new Set<string>([
  "name",
  "global",
  "verifyConnection",
  "closeTimeout",
  "logger",
  "observer",
  "observers",
  "sanitize",
  "maxStatementLength",
]);

interface NormalizedSqlConfig {
  readonly name: string;
  readonly url: string | URL | undefined;
  readonly sqlOptions: SQL.Options | undefined;
  readonly verifyConnection: boolean;
  readonly closeTimeout: number;
  readonly logger: Logger | undefined;
  readonly observers: readonly SqlObserver[];
  readonly sanitize: ((sql: string) => string) | undefined;
  readonly maxStatementLength: number | undefined;
}

function isSqlOptionsObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !(value instanceof URL);
}

function normalizeConnectionName(name?: string): string {
  if (name === undefined) return DEFAULT_CONNECTION_NAME;
  if (typeof name !== "string") {
    throw new SqlConfigurationError("SQL connection name must be a string.");
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed !== name) {
    throw new SqlConfigurationError(
      "SQL connection name must be a non-empty string without leading or trailing whitespace.",
    );
  }
  return trimmed;
}

function validateExtraOptions(
  raw: Record<string, unknown>,
  expectedName?: string,
): {
  name: string;
  verifyConnection: boolean;
  closeTimeout: number;
  logger: Logger | undefined;
  observers: readonly SqlObserver[];
  sanitize: ((sql: string) => string) | undefined;
  maxStatementLength: number | undefined;
} {
  const optionName =
    raw.name === undefined ? undefined : normalizeConnectionName(raw.name as string);
  if (expectedName !== undefined && optionName !== undefined && optionName !== expectedName) {
    throw new SqlConfigurationError(
      `SqlModule.forRootAsync name "${expectedName}" conflicts with factory-returned name "${optionName}".`,
    );
  }
  const name = expectedName ?? optionName ?? DEFAULT_CONNECTION_NAME;

  const verifyConnection = raw.verifyConnection === undefined ? true : raw.verifyConnection;
  if (typeof verifyConnection !== "boolean") {
    throw new SqlConfigurationError("SQL verifyConnection option must be a boolean.");
  }
  if (raw.global !== undefined && typeof raw.global !== "boolean") {
    throw new SqlConfigurationError("SQL global option must be a boolean.");
  }

  const closeTimeout =
    raw.closeTimeout === undefined ? DEFAULT_SQL_CLOSE_TIMEOUT : raw.closeTimeout;
  if (typeof closeTimeout !== "number" || !Number.isFinite(closeTimeout) || closeTimeout < 0) {
    throw new SqlConfigurationError(
      "SQL closeTimeout option must be a non-negative finite number (in milliseconds).",
    );
  }

  const observers = normalizeSqlObservers(
    raw.observer as SqlObserver | undefined,
    raw.observers as readonly SqlObserver[] | undefined,
  );

  if (raw.sanitize !== undefined && typeof raw.sanitize !== "function") {
    throw new SqlConfigurationError("SQL sanitize option must be a function.");
  }
  if (
    raw.maxStatementLength !== undefined &&
    (typeof raw.maxStatementLength !== "number" ||
      !Number.isInteger(raw.maxStatementLength) ||
      raw.maxStatementLength <= 0)
  ) {
    throw new SqlConfigurationError("SQL maxStatementLength option must be a positive integer.");
  }

  return {
    name,
    verifyConnection,
    closeTimeout,
    logger: raw.logger as Logger | undefined,
    observers,
    sanitize: raw.sanitize as ((sql: string) => string) | undefined,
    maxStatementLength: raw.maxStatementLength as number | undefined,
  };
}

function stripExtraOptions(raw: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!EXTRA_OPTION_KEYS.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

function normalizeUrlAndOptions(
  urlOrOptions: unknown,
  extraOptions?: unknown,
  expectedName?: string,
): NormalizedSqlConfig {
  if (typeof urlOrOptions === "string" || urlOrOptions instanceof URL) {
    if (typeof urlOrOptions === "string" && urlOrOptions.trim().length === 0) {
      throw new SqlConfigurationError("SQL connection URL must be a non-empty string.");
    }
    if (extraOptions !== undefined && !isSqlOptionsObject(extraOptions)) {
      throw new SqlConfigurationError("SqlModule.forRoot options must be a plain object.");
    }
    const rawObj = (extraOptions ?? {}) as Record<string, unknown>;
    if ("url" in rawObj && rawObj.url !== undefined) {
      throw new SqlConfigurationError(
        'Do not specify "url" in options when passing a connection URL as the first argument.',
      );
    }
    if ("filename" in rawObj && rawObj.filename !== undefined) {
      throw new SqlConfigurationError(
        'Do not specify "filename" in options when passing a connection URL as the first argument.',
      );
    }
    const extra = validateExtraOptions(rawObj, expectedName);
    const cleaned = stripExtraOptions(rawObj);
    return {
      url: urlOrOptions,
      sqlOptions: Object.keys(cleaned).length > 0 ? (cleaned as SQL.Options) : undefined,
      ...extra,
    };
  }

  if (extraOptions !== undefined) {
    throw new SqlConfigurationError(
      "Second argument to SqlModule.forRoot is only allowed when the first argument is a connection URL.",
    );
  }
  if (!isSqlOptionsObject(urlOrOptions)) {
    throw new SqlConfigurationError(
      "SqlModule.forRoot expects a connection URL string, URL instance, or plain options object.",
    );
  }
  if (
    "url" in urlOrOptions &&
    typeof urlOrOptions.url === "string" &&
    urlOrOptions.url.trim().length === 0
  ) {
    throw new SqlConfigurationError("SQL connection URL must be a non-empty string.");
  }
  const extra = validateExtraOptions(urlOrOptions, expectedName);
  const cleaned = stripExtraOptions(urlOrOptions);
  return {
    url: undefined,
    sqlOptions: cleaned as SQL.Options,
    ...extra,
  };
}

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
      typeof urlOrOptions === "object" && urlOrOptions !== null && !(urlOrOptions instanceof URL)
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
    if (typeof options.useFactory !== "function") {
      throw new SqlConfigurationError("SqlModule.forRootAsync requires a useFactory function.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync inject must be an array.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new SqlConfigurationError("SqlModule.forRootAsync imports must be an array.");
    }
    if (options.global !== undefined && typeof options.global !== "boolean") {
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
