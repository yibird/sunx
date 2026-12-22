import type {
  InjectionToken,
  ModuleInput,
  ProviderDependency,
  ResolvedDependencies,
} from "@sunxjs/core";
import { PrismaConfigurationError } from "./errors.ts";
import type { PrismaClientLike } from "./transaction/types.ts";

type ClassConstructor<T> = new (...args: never[]) => T;

export interface PrismaCommonOptions {
  /** 客户端名称（默认 `"default"`）。 */
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  /** 启动期是否调用 `client.connect()`，默认 `true`。 */
  readonly autoConnect?: boolean;
  /** 启动期是否执行一次轻量连通性探测（`SELECT 1`），默认 `false`。 */
  readonly verifyConnection?: boolean;
  /** 停机期是否调用 `client.close()`；`target`/`factory` 默认 `true`，外部传入 `client` 默认 `false`。 */
  readonly autoDisconnect?: boolean;
}

export interface PrismaPrebuiltClientOptions<
  TClient extends PrismaClientLike = any,
> extends PrismaCommonOptions {
  /** 已构造的 Prisma 8 客户端实例（由 `postgres()` 或 `sqlite()` 创建）。 */
  readonly client: TClient;
}

export interface PrismaFactoryClientOptions<
  TClient extends PrismaClientLike = any,
> extends PrismaCommonOptions {
  /** 自定义创建 Prisma 8 客户端实例的同步或异步工厂函数。 */
  readonly factory: () => TClient | Promise<TClient>;
}

export interface PrismaPostgresTargetOptions extends PrismaCommonOptions {
  /** 使用 `@prisma/orm-postgres/runtime` 构建客户端。 */
  readonly target: "postgres";
  /** 由 `contractFromJson()` 或 `defineContract()` 产生的 Prisma 8 contract。 */
  readonly contract: unknown;
  readonly url?: string;
  readonly binding?: unknown;
  readonly pg?: unknown;
  readonly password?: string | (() => string | Promise<string>);
  readonly poolOptions?: Readonly<Record<string, unknown>>;
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly collections?: unknown;
  readonly transactionOptions?: Readonly<Record<string, unknown>>;
  /** 透传给 `postgres()` 的其他选项。 */
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface PrismaSqliteTargetOptions extends PrismaCommonOptions {
  /** 使用 `@prisma/orm-sqlite/runtime` 构建客户端。 */
  readonly target: "sqlite";
  /** 由 `contractFromJson()` 或 `defineContract()` 产生的 Prisma 8 contract。 */
  readonly contract: unknown;
  readonly path?: string;
  readonly collections?: unknown;
  readonly transactionOptions?: Readonly<Record<string, unknown>>;
  /** 透传给 `sqlite()` 的其他选项。 */
  readonly config?: Readonly<Record<string, unknown>>;
}

export type PrismaModuleOptions<TClient extends PrismaClientLike = any> =
  | PrismaPrebuiltClientOptions<TClient>
  | PrismaFactoryClientOptions<TClient>
  | PrismaPostgresTargetOptions
  | PrismaSqliteTargetOptions;

export type PrismaModuleFactoryOptions<TClient extends PrismaClientLike = any> =
  | Omit<PrismaPrebuiltClientOptions<TClient>, "name" | "global">
  | Omit<PrismaFactoryClientOptions<TClient>, "name" | "global">
  | Omit<PrismaPostgresTargetOptions, "name" | "global">
  | Omit<PrismaSqliteTargetOptions, "name" | "global">;

/** @deprecated 请优先使用 `PrismaModule.forRootAsync({ useFactory })`。 */
export interface PrismaOptionsFactory {
  createPrismaOptions(
    name: string,
  ): Promise<PrismaModuleFactoryOptions> | PrismaModuleFactoryOptions;
}

export interface PrismaModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> {
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  readonly imports?: readonly ModuleInput[];
  readonly inject?: D;
  readonly useFactory?: (
    ...dependencies: ResolvedDependencies<D>
  ) => Promise<PrismaModuleFactoryOptions> | PrismaModuleFactoryOptions;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useClass?: ClassConstructor<PrismaOptionsFactory>;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useExisting?: InjectionToken<PrismaOptionsFactory>;
}

const KNOWN_KEYS = new Set<string>([
  "name",
  "global",
  "autoConnect",
  "verifyConnection",
  "autoDisconnect",
  "client",
  "factory",
  "target",
  "contract",
  "url",
  "binding",
  "pg",
  "password",
  "poolOptions",
  "cursor",
  "path",
  "collections",
  "transactionOptions",
  "config",
]);

export function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertNoUnknownKeys(options: Record<string, unknown>, context: string): void {
  for (const key of Object.keys(options)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new PrismaConfigurationError(`Unknown option "${key}" in ${context}.`);
    }
  }
}

export function normalizeGlobalOption(value: unknown, context: string): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean") {
    throw new PrismaConfigurationError(`${context} option "global" must be a boolean.`);
  }
  return value;
}

export function validateSource(
  options: Record<string, unknown>,
  context: string,
): "client" | "factory" | "target" {
  const hasClient = options.client !== undefined;
  const hasFactory = options.factory !== undefined;
  const hasTarget = options.target !== undefined;
  const count = (hasClient ? 1 : 0) + (hasFactory ? 1 : 0) + (hasTarget ? 1 : 0);
  if (count !== 1) {
    throw new PrismaConfigurationError(
      `${context} requires exactly one source: "client", "factory", or "target" ("postgres" | "sqlite").`,
    );
  }
  if (hasFactory && typeof options.factory !== "function") {
    throw new PrismaConfigurationError(`${context} "factory" must be a function.`);
  }
  if (hasTarget) {
    if (options.target !== "postgres" && options.target !== "sqlite") {
      throw new PrismaConfigurationError(
        `${context} "target" must be "postgres" or "sqlite", received "${String(options.target)}".`,
      );
    }
    if (!options.contract || typeof options.contract !== "object") {
      throw new PrismaConfigurationError(
        `${context} with target "${options.target}" requires a Prisma 8 "contract" object.`,
      );
    }
    if (options.target === "postgres") {
      const pgSources =
        (options.url !== undefined ? 1 : 0) +
        (options.binding !== undefined ? 1 : 0) +
        (options.pg !== undefined ? 1 : 0);
      if (pgSources > 1) {
        throw new PrismaConfigurationError(
          `${context} target "postgres" accepts at most one of "url", "binding", or "pg".`,
        );
      }
      if (options.path !== undefined) {
        throw new PrismaConfigurationError(
          `${context} option "path" is only valid for target "sqlite".`,
        );
      }
    } else if (
      options.url !== undefined ||
      options.binding !== undefined ||
      options.pg !== undefined ||
      options.poolOptions !== undefined ||
      options.cursor !== undefined ||
      options.password !== undefined
    ) {
      throw new PrismaConfigurationError(
        `${context} Postgres connection options cannot be used with target "sqlite".`,
      );
    }
    return "target";
  }
  return hasClient ? "client" : "factory";
}
