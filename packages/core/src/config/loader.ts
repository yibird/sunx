// @sunxjs/transform-ignore
import { ConfigError } from "../error.ts";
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

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
/** 有限十进制数字模式：避免将空串、十六进制、带前导零的编号误转为数字。 */
const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
/** 禁止作为配置键名的原型污染敏感属性。 */
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * 判断值是否为普通对象（或 null 原型对象 / ESM 模块命名空间）。
 * 排除 `Date`、`RegExp`、`Map`、`Set`、`URL`、类实例等内置/自定义对象，避免深度合并时被展开为空对象 `{}`。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertConfigObject(value: unknown, file: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ConfigError(`Configuration file "${file}" must export or contain a plain object.`);
  }
  return value;
}

/** 递归校验并克隆普通对象/数组，防止嵌套层中的原型污染键且隔离 ESM 模块导出引用。 */
function cloneAndValidateConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i++) copy[i] = cloneAndValidateConfigValue(value[i]);
    return copy;
  }
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new ConfigError(`Forbidden configuration key "${key}".`);
    copy[key] = cloneAndValidateConfigValue(value[key]);
  }
  return copy;
}

/** 深度合并两份普通配置对象：普通对象递归合并，数组与非普通对象（含 Date/Map/标量）由后者整体替换并克隆。 */
function mergeConfig(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    if (FORBIDDEN_KEYS.has(key)) throw new ConfigError(`Forbidden configuration key "${key}".`);
    const next = override[key];
    const previous = merged[key];
    if (isPlainObject(previous) && isPlainObject(next)) {
      merged[key] = mergeConfig(previous, next);
    } else {
      merged[key] = cloneAndValidateConfigValue(next);
    }
  }
  return merged;
}

function normalizeEnvironments(environment: ConfigEnvironment | undefined): readonly string[] {
  if (environment === undefined) return [];
  const list = typeof environment === "string" ? [environment] : [...environment];
  const unique: string[] = [];
  for (const name of list) {
    if (typeof name !== "string" || !ENVIRONMENT_PATTERN.test(name)) {
      throw new ConfigError(
        `Invalid configuration environment "${String(name)}"; use letters, numbers, "_" or "-".`,
      );
    }
    if (!unique.includes(name)) unique.push(name);
  }
  return unique;
}

function normalizeExtensions(
  extensions: readonly ConfigExtension[] | undefined,
): readonly ConfigExtension[] {
  const list = extensions ?? CONFIG_EXTENSIONS;
  if (list.length === 0) throw new ConfigError("At least one configuration extension is required.");
  const unique: ConfigExtension[] = [];
  for (const extension of list) {
    if (!CONFIG_EXTENSIONS.includes(extension)) {
      throw new ConfigError(`Unsupported configuration extension "${String(extension)}".`);
    }
    if (!unique.includes(extension)) unique.push(extension);
  }
  return unique;
}

async function readConfigFile(file: string): Promise<string> {
  try {
    // 去除可能存在的 UTF-8 BOM，避免 JSON/YAML 首字符解析失败。
    return (await Bun.file(file).text()).replace(/^\uFEFF/, "");
  } catch (cause) {
    throw new ConfigError(`Failed to read configuration file "${file}".`, { cause });
  }
}

async function parseJson(file: string): Promise<Record<string, unknown>> {
  const text = await readConfigFile(file);
  try {
    return assertConfigObject(JSON.parse(text), file);
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    throw new ConfigError(`Failed to parse JSON configuration "${file}".`, { cause });
  }
}

async function parseYaml(file: string): Promise<Record<string, unknown>> {
  // 通过运行时探测 Bun 内置 YAML 解析器，避免引入第三方 YAML 依赖。
  const parser = (Bun as typeof Bun & { YAML?: { parse(input: string): unknown } }).YAML;
  if (!parser) throw new ConfigError("YAML configuration requires Bun.YAML support.");
  const text = await readConfigFile(file);
  try {
    return assertConfigObject(parser.parse(text) ?? {}, file);
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    throw new ConfigError(`Failed to parse YAML configuration "${file}".`, { cause });
  }
}

/**
 * 加载 JS/TS 配置模块，导出优先级为：`default` > `config` > 命名空间对象本身。
 * 若导出值为函数，则以 `{ environment }` 调用并支持返回 Promise。
 */
async function parseModule(
  file: string,
  environment: readonly string[],
): Promise<Record<string, unknown>> {
  let namespace: Record<string, unknown>;
  try {
    namespace = (await import(Bun.pathToFileURL(file).href)) as Record<string, unknown>;
  } catch (cause) {
    throw new ConfigError(`Failed to load configuration module "${file}".`, { cause });
  }
  const hasDefault = Object.hasOwn(namespace, "default") && namespace.default !== undefined;
  const hasConfig = Object.hasOwn(namespace, "config") && namespace.config !== undefined;
  // 命名空间导出直接浅拷贝为普通对象，兼容各运行时 ESM Module Namespace 原型差异。
  let value: unknown = hasDefault
    ? namespace.default
    : hasConfig
      ? namespace.config
      : { ...namespace };
  if (typeof value === "function") {
    try {
      value = await (value as (context: { environment: readonly string[] }) => unknown)({
        environment,
      });
    } catch (cause) {
      throw new ConfigError(`Configuration function in "${file}" failed.`, { cause });
    }
  }
  // 仅将 `undefined`（例如空函数返回）视为空对象；显式 `export default null` 按非法对象拒绝，与 JSON 行为一致。
  return assertConfigObject(value === undefined ? {} : value, file);
}

async function loadFile(
  file: string,
  environment: readonly string[],
): Promise<Record<string, unknown>> {
  const lower = file.toLowerCase();
  if (lower.endsWith(".json")) return parseJson(file);
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return parseYaml(file);
  return parseModule(file, environment);
}

function coerceEnvValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (DECIMAL_PATTERN.test(raw)) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && (raw.includes(".") || Number.isSafeInteger(numeric)))
      return numeric;
  }
  return raw;
}

/**
 * 将环境变量解析为嵌套普通配置对象（默认按 `"__"` 分段并转小写），并拒绝原型污染敏感键。
 * 可独立使用，或通过 `loadConfig({ env })` 自动叠加在配置文件之上。
 */
export function loadEnvConfig(options: ConfigEnvOptions = {}): Record<string, unknown> {
  const source = options.source ?? process.env;
  const prefix = options.prefix ?? "";
  const separator = options.separator ?? "__";
  const lowercase = options.lowercase ?? true;
  const coerce = options.coerce === true;
  const parseKey = options.parseKey;
  const result: Record<string, unknown> = {};

  for (const key of Object.keys(source)) {
    const rawValue = source[key];
    if (rawValue === undefined) continue;
    let stripped = key;
    if (prefix.length > 0) {
      if (!key.startsWith(prefix)) continue;
      stripped = key.slice(prefix.length);
      if (stripped.length === 0) continue;
    }

    let rawSegments: readonly string[] | undefined;
    if (parseKey) {
      rawSegments = parseKey(stripped);
    } else {
      const split = separator.length > 0 ? stripped.split(separator) : [stripped];
      rawSegments = lowercase ? split.map((part) => part.toLowerCase()) : split;
    }
    if (!rawSegments || rawSegments.length === 0) continue;

    const segments: string[] = [];
    for (const segment of rawSegments) {
      if (segment.length === 0) continue;
      if (FORBIDDEN_KEYS.has(segment))
        throw new ConfigError(`Forbidden configuration key "${segment}".`);
      segments.push(segment);
    }
    if (segments.length === 0) continue;

    const value = coerce ? coerceEnvValue(rawValue) : rawValue;
    let target = result;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i]!;
      const existing = target[segment];
      if (isPlainObject(existing)) {
        target = existing;
      } else {
        const next: Record<string, unknown> = {};
        target[segment] = next;
        target = next;
      }
    }
    target[segments[segments.length - 1]!] = value;
  }
  return result;
}

function formatSchemaIssue(issue: StandardSchemaIssue): string {
  if (!issue.path || issue.path.length === 0) return issue.message;
  const path = issue.path
    .map((segment) =>
      String(
        typeof segment === "object" && segment !== null && "key" in segment ? segment.key : segment,
      ),
    )
    .join(".");
  return `${path}: ${issue.message}`;
}

async function validateWithSchema(
  values: Record<string, unknown>,
  schema: ConfigSchema,
): Promise<Record<string, unknown>> {
  if (typeof schema === "function") {
    let output: unknown;
    try {
      output = await schema(values);
    } catch (cause) {
      if (cause instanceof ConfigError) throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new ConfigError(`Configuration validation failed: ${detail}`, { cause });
    }
    if (isPlainObject(output)) {
      return cloneAndValidateConfigValue(output) as Record<string, unknown>;
    }
    return values;
  }
  const standard =
    typeof schema === "object" && schema !== null
      ? (schema as StandardSchemaV1)["~standard"]
      : undefined;
  if (!standard || typeof standard.validate !== "function") {
    throw new ConfigError(
      "Configuration schema must be a Standard Schema v1 object or a validator function.",
    );
  }
  let result: StandardSchemaResult;
  try {
    result = await standard.validate(values);
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigError(`Configuration validation failed: ${detail}`, { cause });
  }
  if (result && typeof result === "object" && "issues" in result && result.issues) {
    const detail = result.issues.map(formatSchemaIssue).join("; ") || "invalid configuration";
    throw new ConfigError(`Configuration validation failed: ${detail}`, { cause: result.issues });
  }
  const output =
    result && typeof result === "object" && "value" in result ? result.value : undefined;
  if (isPlainObject(output)) {
    return cloneAndValidateConfigValue(output) as Record<string, unknown>;
  }
  return values;
}

/**
 * 按目录加载配置：先按扩展名顺序读取 `config.*`，再按激活环境顺序读取
 * `config.<environment>.*`，最后按需叠加环境变量并执行 `schema` 校验；对象深度合并，
 * 数组后值覆盖前值。JS/TS 模块可导出对象、`config` 或返回对象（可异步）的默认函数。
 */
export async function loadConfig<
  T extends object = Record<string, unknown>,
  C extends Config<T> = Config<T>,
>(options: ConfigLoadOptions<T, C> = {}): Promise<LoadedConfig<T, C>> {
  const Target = options.as ?? (Config as unknown as ConfigConstructor<T, C>);
  if (
    typeof Target !== "function" ||
    (Target !== (Config as unknown) && !(Target.prototype instanceof Config))
  ) {
    throw new ConfigError('Configuration "as" option must be Config or a subclass of Config.');
  }
  const [{ readdir, stat }, { join, resolve: resolvePath }] = await Promise.all([
    import("node:fs/promises"),
    import("node:path"),
  ]);
  const directory = resolvePath(options.directory ?? process.cwd());
  const environment = normalizeEnvironments(options.environment);
  const extensions = normalizeExtensions(options.extensions);
  const optional = options.optional === true;
  const envOptions: ConfigEnvOptions | undefined =
    options.env === true
      ? {}
      : options.env && typeof options.env === "object"
        ? options.env
        : undefined;
  const allowEmptyFiles = optional || envOptions !== undefined;

  let directoryEntries: Set<string> | undefined;
  try {
    const info = await stat(directory);
    if (!info.isDirectory())
      throw new ConfigError(`Configuration path "${directory}" is not a directory.`);
    // 单次 readdir 构建文件名索引，替代 18+ 次串行 Bun.file().exists() 系统调用。
    directoryEntries = new Set(await readdir(directory));
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    if (optional && (cause as { code?: unknown })?.code === "ENOENT") {
      directoryEntries = undefined;
    } else {
      throw new ConfigError(`Configuration directory "${directory}" does not exist.`, { cause });
    }
  }

  const sources: string[] = [];
  let values: Record<string, unknown> = {};
  if (directoryEntries !== undefined) {
    const candidates: string[] = [];
    for (const extension of extensions) candidates.push(`config${extension}`);
    for (const name of environment) {
      for (const extension of extensions) candidates.push(`config.${name}${extension}`);
    }
    for (const filename of candidates) {
      if (!directoryEntries.has(filename)) continue;
      const file = join(directory, filename);
      values = mergeConfig(values, await loadFile(file, environment));
      sources.push(file);
    }
  }
  if (sources.length === 0 && !allowEmptyFiles) {
    const profileHint = environment.length ? ` or config.<${environment.join("|")}>.{...}` : "";
    throw new ConfigError(
      `No configuration files found in "${directory}". Expected config.{${extensions.join(",")}}${profileHint}.`,
    );
  }
  if (envOptions !== undefined) {
    values = mergeConfig(values, loadEnvConfig(envOptions));
  }
  if (options.schema !== undefined) {
    values = await validateWithSchema(values, options.schema);
  }
  const typedValues = values as T;
  return {
    config: new Target(typedValues),
    values: typedValues,
    sources,
    environment,
  };
}
