import type { Database } from "bun:sqlite";
import type {
  InjectionToken,
  ModuleInput,
  ProviderDependency,
  ResolvedDependencies,
} from "@sunxjs/core";
import { SQL } from "bun";
import { DrizzleConfigurationError } from "./errors.ts";
import { isBoolean, isFunc } from "@sunxjs/core/internal";

function isDrizzleInstanceLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const candidate = value as {
    readonly $client?: unknown;
    readonly _?: { readonly fullSchema?: unknown; readonly schema?: unknown } | null;
  };
  if (candidate.$client !== undefined) return true;
  return (
    candidate._ !== undefined &&
    candidate._ !== null &&
    typeof candidate._ === "object" &&
    ("fullSchema" in candidate._ || "schema" in candidate._)
  );
}

function isSupportedRawClient(value: unknown): boolean {
  if (value instanceof SQL) return true;
  if (!value || typeof value !== "object") return false;
  const c = value as { exec?: unknown; prepare?: unknown; query?: unknown; close?: unknown };
  return isFunc(c.exec) && isFunc(c.prepare) && isFunc(c.query) && isFunc(c.close);
}

type ClassConstructor<T> = new (...args: never[]) => T;
export type DrizzleFactoryFn = (options: Record<string, unknown>) => object;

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

export function assertNoUnknownKeys(options: Record<string, unknown>, context: string): void {
  for (const key of Object.keys(options)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new DrizzleConfigurationError(`Unknown option "${key}" in ${context}.`);
    }
  }
}

export function normalizeGlobalOption(value: unknown, context: string): boolean {
  if (value === undefined) return true;
  if (!isBoolean(value)) {
    throw new DrizzleConfigurationError(`${context} option "global" must be a boolean.`);
  }
  return value;
}

export function validateSourceCount(options: DrizzleModuleOptions, hasOuterSql: boolean): void {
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
  if (options.client !== undefined) {
    if (isDrizzleInstanceLike(options.client)) {
      throw new DrizzleConfigurationError(
        'DrizzleModule "client" received a Drizzle database instance. Pass it via "db" instead of "client".',
      );
    }
    if (options.drizzle === undefined && !isSupportedRawClient(options.client)) {
      throw new DrizzleConfigurationError(
        'DrizzleModule "client" must be a Bun.SQL or bun:sqlite Database instance. For a prebuilt Drizzle database, pass it via "db"; for a custom driver, pass "drizzle".',
      );
    }
  }
}
