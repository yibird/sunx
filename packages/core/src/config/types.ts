// @sunxjs/transform-ignore
import { Config, type ConfigConstructor } from "./config.ts";

/** 支持扫描的配置文件扩展名，按默认优先级（JSON → YAML → JS/TS）排列。 */
export const CONFIG_EXTENSIONS = [
  ".json",
  ".yaml",
  ".yml",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
] as const;
/** 受支持的配置文件扩展名联合类型。 */
export type ConfigExtension = (typeof CONFIG_EXTENSIONS)[number];
/** 激活的环境/Profile 名称，可传单个字符串或按覆盖顺序排列的数组。 */
export type ConfigEnvironment = string | readonly string[];

/** 环境变量配置解析选项。 */
export interface ConfigEnvOptions {
  /** 环境变量前缀（如 `"APP_"`）；设置后仅读取并剥离该前缀的变量。 */
  readonly prefix?: string;
  /** 嵌套键分隔符，默认 `"__"`（如 `DATABASE__HOST` → `database.host`）；设为 `""` 禁用拆分。 */
  readonly separator?: string;
  /** 是否将拆分后的键段转为小写；默认 `true`。 */
  readonly lowercase?: boolean;
  /** 是否自动将 `"true"`/`"false"` 和有限十进制数字字符串转为布尔/数字；默认 `false`。 */
  readonly coerce?: boolean;
  /** 环境变量源对象；默认 `process.env`。 */
  readonly source?: Readonly<Record<string, string | undefined>>;
  /** 自定义键映射函数（在剥离 `prefix` 后调用）；返回路径段数组，返回 `undefined` 或空数组则跳过。 */
  readonly parseKey?: (key: string) => readonly string[] | undefined;
}

/** Standard Schema v1 校验问题条目（零第三方依赖，兼容 Zod / Valibot / ArkType 等）。 */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

/** Standard Schema v1 校验结果。 */
export type StandardSchemaResult<Output = unknown> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

/** Standard Schema v1 兼容契约接口。 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version?: 1;
    readonly vendor?: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

/** 配置校验器：支持 Standard Schema v1 对象或同步/异步校验函数。 */
export type ConfigSchema<Output = unknown> =
  StandardSchemaV1<unknown, Output> | ((value: unknown) => Output | void | Promise<Output | void>);

export interface ConfigLoadOptions<
  T extends object = Record<string, unknown>,
  C extends Config<T> = Config<T>,
> {
  /** 配置目录；默认 process.cwd()。 */
  readonly directory?: string;
  /** 激活环境/Profile；多个环境按顺序深度覆盖。 */
  readonly environment?: ConfigEnvironment;
  /** 要扫描的扩展名及顺序；默认 JSON → YAML → JS/TS。 */
  readonly extensions?: readonly ConfigExtension[];
  /** 是否允许配置目录缺失或无任何配置文件；默认 `false`。 */
  readonly optional?: boolean;
  /** 是否从环境变量叠加配置（合并在文件之上）；可传 `true` 或详细选项。启用时允许零配置文件。 */
  readonly env?: boolean | ConfigEnvOptions;
  /** 合并完成后的配置校验器（Standard Schema v1 或同步/异步校验函数）；返回普通对象时以其作为最终强类型配置。 */
  readonly schema?: ConfigSchema<T>;
  /**
   * 强类型 `Config` 派生类（如 `export class AppConfig extends Config<AppConfigValues> {}`）。
   * 传入后 `loaded.config` 为该派生类实例；传给 `createApp(..., { config })` 时自动全局注册 `Config` 与该派生类 Token。
   */
  readonly as?: ConfigConstructor<T, C>;
}

/** `loadConfig()` 的完整加载结果，包含强类型 `Config` 实例、合并后的只读对象与实际命中的文件列表。 */
export interface LoadedConfig<
  T extends object = Record<string, unknown>,
  C extends Config<T> = Config<T>,
> {
  readonly config: C;
  readonly values: Readonly<T>;
  readonly sources: readonly string[];
  readonly environment: readonly string[];
}
