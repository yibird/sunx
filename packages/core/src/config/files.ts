// @sunxjs/transform-ignore
import { ConfigError } from "../error.ts";
import { CONFIG_EXTENSIONS, type ConfigExtension } from "./types.ts";
import { assertConfigObject } from "./merge.ts";
import { isFunc } from "../internal/is.ts";

export function normalizeExtensions(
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
  if (isFunc(value)) {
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

export async function loadFile(
  file: string,
  environment: readonly string[],
): Promise<Record<string, unknown>> {
  const lower = file.toLowerCase();
  if (lower.endsWith(".json")) return parseJson(file);
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return parseYaml(file);
  return parseModule(file, environment);
}
