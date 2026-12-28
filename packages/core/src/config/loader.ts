// @sunxjs/transform-ignore
import { ConfigError } from "../error.ts";
import { Config, type ConfigConstructor } from "./config.ts";
import type { ConfigEnvOptions, ConfigLoadOptions, LoadedConfig } from "./types.ts";
import { mergeConfig } from "./merge.ts";
import { normalizeEnvironments, loadEnvConfig } from "./environment.ts";
import { normalizeExtensions, loadFile } from "./files.ts";
import { validateWithSchema } from "./schema.ts";
import { isBoolean, isFunc, isString } from "../internal/is.ts";
import { isPlainObject } from "../internal/object.ts";

const KNOWN_LOAD_OPTIONS = new Set<string>([
  "directory",
  "environment",
  "extensions",
  "optional",
  "env",
  "schema",
  "as",
]);

function assertLoadOptions(options: unknown): asserts options is ConfigLoadOptions {
  if (!isPlainObject(options)) {
    throw new ConfigError("loadConfig() options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (!KNOWN_LOAD_OPTIONS.has(key)) {
      throw new ConfigError(`Unknown option "${key}" in loadConfig().`);
    }
  }
  if (options.directory !== undefined && !isString(options.directory)) {
    throw new ConfigError('loadConfig() option "directory" must be a string.');
  }
  if (options.optional !== undefined && !isBoolean(options.optional)) {
    throw new ConfigError('loadConfig() option "optional" must be a boolean.');
  }
  if (options.env !== undefined && !isBoolean(options.env) && !isPlainObject(options.env)) {
    throw new ConfigError('loadConfig() option "env" must be a boolean or plain object.');
  }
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
  assertLoadOptions(options);
  const Target = options.as ?? (Config as unknown as ConfigConstructor<T, C>);
  if (
    !isFunc(Target) ||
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
