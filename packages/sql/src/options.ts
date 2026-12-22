import { isRecord } from "@sunxjs/core/internal";
import type { AsyncModuleConfig, Logger, ProviderDependency } from "@sunxjs/core";
import { SQL } from "bun";
import { SqlConfigurationError } from "./errors.ts";
import { DEFAULT_SQL_CLOSE_TIMEOUT } from "./manager.ts";
import { normalizeSqlObservers } from "./trace/observation.ts";
import type { SqlObserver } from "./trace/types.ts";

export const DEFAULT_CONNECTION_NAME = "default";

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

export interface NormalizedSqlConfig {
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

export function isSqlOptionsObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !(value instanceof URL);
}

export function normalizeConnectionName(name?: string): string {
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

export function normalizeUrlAndOptions(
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
