// @sunxjs/transform-ignore
import { isPlainObject } from "../internal/object.ts";
import { ConfigError } from "../error.ts";
import type { ConfigEnvironment, ConfigEnvOptions } from "./types.ts";
import { FORBIDDEN_KEYS } from "./merge.ts";
import { isArray, isBoolean, isFunc, isString } from "../internal/is.ts";

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
/** 有限十进制数字模式：避免将空串、十六进制、带前导零的编号误转为数字。 */
const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const KNOWN_ENV_OPTIONS = new Set<string>([
  "prefix",
  "separator",
  "lowercase",
  "coerce",
  "source",
  "parseKey",
]);

function assertEnvOptions(options: unknown): asserts options is ConfigEnvOptions {
  if (!isPlainObject(options)) {
    throw new ConfigError("loadEnvConfig() options must be a plain object.");
  }
  for (const key of Object.keys(options)) {
    if (KNOWN_ENV_OPTIONS.has(key)) continue;
    if (key === "env") {
      throw new ConfigError('Unknown option "env" in loadEnvConfig(). Did you mean "source"?');
    }
    if (key === "schema") {
      throw new ConfigError(
        'Unknown option "schema" in loadEnvConfig(). Pass "schema" to loadConfig() instead.',
      );
    }
    throw new ConfigError(`Unknown option "${key}" in loadEnvConfig().`);
  }
  if (options.prefix !== undefined && !isString(options.prefix)) {
    throw new ConfigError('loadEnvConfig() option "prefix" must be a string.');
  }
  if (options.separator !== undefined && !isString(options.separator)) {
    throw new ConfigError('loadEnvConfig() option "separator" must be a string.');
  }
  if (options.lowercase !== undefined && !isBoolean(options.lowercase)) {
    throw new ConfigError('loadEnvConfig() option "lowercase" must be a boolean.');
  }
  if (options.coerce !== undefined && !isBoolean(options.coerce)) {
    throw new ConfigError('loadEnvConfig() option "coerce" must be a boolean.');
  }
  if (options.parseKey !== undefined && !isFunc(options.parseKey)) {
    throw new ConfigError('loadEnvConfig() option "parseKey" must be a function.');
  }
  if (
    options.source !== undefined &&
    (options.source === null || typeof options.source !== "object" || isArray(options.source))
  ) {
    throw new ConfigError('loadEnvConfig() option "source" must be an object.');
  }
}

export function normalizeEnvironments(
  environment: ConfigEnvironment | undefined,
): readonly string[] {
  if (environment === undefined) return [];
  const list = isString(environment) ? [environment] : [...environment];
  const unique: string[] = [];
  for (const name of list) {
    if (!isString(name) || !ENVIRONMENT_PATTERN.test(name)) {
      throw new ConfigError(
        `Invalid configuration environment "${String(name)}"; use letters, numbers, "_" or "-".`,
      );
    }
    if (!unique.includes(name)) unique.push(name);
  }
  return unique;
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
  assertEnvOptions(options);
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
