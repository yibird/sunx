import type {
  InjectionToken,
  ModuleInput,
  ProviderDependency,
  ResolvedDependencies,
} from "@sunxjs/core";
import { DataSource, type DataSourceOptions } from "typeorm";
import { TypeOrmConfigurationError } from "./errors.ts";

export type ClassConstructor<T> = new (...args: never[]) => T;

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

export function isRecord(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateExtraOptions(options: TypeOrmModuleExtraOptions): void {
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
