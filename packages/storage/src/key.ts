import { StorageConfigurationError, StorageKeyError } from "./errors.ts";
import { isString } from "@sunxjs/core/internal";

/** 逻辑 Key 默认最大 UTF-8 字节长度（与 S3 对象键上限一致）。 */
export const DEFAULT_MAX_KEY_LENGTH = 1024;

/** 禁止出现在 Key 或前缀中的 ASCII 控制字符（0x00–0x1F 与 0x7F）。 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/** 匹配 Windows 盘符风格前缀（如 `C:`、`d:/foo`）。 */
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;

/** 常见文件扩展名到标准 MIME 类型的静态映射表。 */
const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/typescript; charset=utf-8",
  json: "application/json; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  yaml: "application/yaml; charset=utf-8",
  yml: "application/yaml; charset=utf-8",
  toml: "application/toml; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  bin: "application/octet-stream",
});

/** Key 规范化选项。 */
export interface NormalizeStorageKeyOptions {
  /** 允许的最大 UTF-8 字节长度，默认 1024。 */
  readonly maxKeyLength?: number;
  /** 是否允许并自动去除单个前导 `/`，默认 `true`。 */
  readonly allowLeadingSlash?: boolean;
}

/** 前缀规范化选项。 */
export interface NormalizeStoragePrefixOptions extends NormalizeStorageKeyOptions {
  /** 是否保留末尾单个 `/`（用于 `list({ prefix: "logs/" })` 区分目录边界与前缀匹配），默认 `false`。 */
  readonly preserveTrailingSlash?: boolean;
}

function resolveMaxKeyLength(maxKeyLength: number | undefined): number {
  const resolved = maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new StorageConfigurationError("maxKeyLength must be a positive integer.");
  }
  return resolved;
}

function validateCommonSecurity(raw: string, label: string, allowLeadingSlash: boolean): string {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    throw new StorageKeyError(
      `Storage ${label} must not contain null bytes or ASCII control characters.`,
    );
  }
  if (raw.includes("\\")) {
    throw new StorageKeyError(
      `Storage ${label} must use "/" as separator and must not contain "\\".`,
    );
  }
  // 必须在去除前导 "/" 之前拦截 UNC 路径（如 "//server/share"）或重复前导斜杠。
  if (raw.startsWith("//")) {
    throw new StorageKeyError(
      `Storage ${label} must not start with "//" or contain empty segments.`,
    );
  }

  let normalized = raw;
  if (normalized.startsWith("/")) {
    if (!allowLeadingSlash) {
      throw new StorageKeyError(`Storage ${label} must not start with "/".`);
    }
    normalized = normalized.slice(1);
  }

  if (WINDOWS_DRIVE_PATTERN.test(normalized)) {
    throw new StorageKeyError(`Storage ${label} must not contain a Windows drive prefix.`);
  }
  if (normalized.includes("//")) {
    throw new StorageKeyError(`Storage ${label} must not contain empty path segments ("//").`);
  }

  return normalized;
}

function validateSegments(normalized: string, label: string): void {
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new StorageKeyError(`Storage ${label} contains forbidden path segment "${segment}".`);
    }
    if (WINDOWS_DRIVE_PATTERN.test(segment)) {
      throw new StorageKeyError(
        `Storage ${label} must not contain a Windows drive segment "${segment}".`,
      );
    }
  }
}

/** 校验字符串 UTF-8 字节长度不超过 `maxKeyLength`（内部复用）。 */
export function assertStorageByteLength(
  normalized: string,
  maxKeyLength: number,
  label: string,
): void {
  // 每个 UTF-16 码元最多编码为 3 个 UTF-8 字节；长度满足 3 倍仍不超限时可跳过原生字节计算。
  if (normalized.length * 3 <= maxKeyLength) return;
  const byteLength = Buffer.byteLength(normalized, "utf8");
  if (byteLength > maxKeyLength) {
    throw new StorageKeyError(
      `Storage ${label} exceeds maximum length of ${maxKeyLength} bytes (got ${byteLength}).`,
    );
  }
}

/**
 * 规范化并校验对象逻辑 Key：
 * - 拒绝空值、`\0` 及 ASCII 控制字符、`\`、Windows 盘符、UNC `//`、`.` / `..` 路径段、`//` 空段、尾部 `/` 与超长 Key。
 * - 默认允许并自动剥离单个前导 `/`（可通过 `allowLeadingSlash: false` 禁止）。
 */
export function normalizeStorageKey(key: string, options?: NormalizeStorageKeyOptions): string {
  if (!isString(key) || key.length === 0) {
    throw new StorageKeyError("Storage key must be a non-empty string.");
  }
  const maxKeyLength = resolveMaxKeyLength(options?.maxKeyLength);
  const allowLeadingSlash = options?.allowLeadingSlash ?? true;
  const normalized = validateCommonSecurity(key, "key", allowLeadingSlash);

  if (normalized.length === 0) {
    throw new StorageKeyError("Storage key must not be empty.");
  }
  if (normalized.endsWith("/")) {
    throw new StorageKeyError('Storage key must not end with "/".');
  }

  validateSegments(normalized, "key");
  assertStorageByteLength(normalized, maxKeyLength, "key");
  return normalized;
}

/**
 * 规范化并校验存储前缀。
 * - `undefined` 或 `""` 返回 `""`（表示无前缀）。
 * - 默认去除单个末尾 `/`（用于命名空间与 `scope()`）；当 `preserveTrailingSlash: true` 时保留单个末尾 `/`（用于 `list({ prefix })`）。
 */
export function normalizeStoragePrefix(
  prefix: string | undefined,
  options?: NormalizeStoragePrefixOptions,
): string {
  if (prefix === undefined || prefix === "") return "";
  if (!isString(prefix)) {
    throw new StorageKeyError("Storage prefix must be a string.");
  }

  const maxKeyLength = resolveMaxKeyLength(options?.maxKeyLength);
  const allowLeadingSlash = options?.allowLeadingSlash ?? true;
  const preserveTrailingSlash = options?.preserveTrailingSlash ?? false;
  const normalized = validateCommonSecurity(prefix, "prefix", allowLeadingSlash);

  if (normalized.length === 0) {
    throw new StorageKeyError('Storage prefix must not be "/".');
  }

  const hasTrailingSlash = normalized.endsWith("/");
  const core = hasTrailingSlash ? normalized.slice(0, -1) : normalized;
  if (core.length === 0) {
    throw new StorageKeyError("Storage prefix must not be empty.");
  }

  validateSegments(core, "prefix");
  const result = preserveTrailingSlash && hasTrailingSlash ? `${core}/` : core;
  assertStorageByteLength(result, maxKeyLength, "prefix");
  return result;
}

/**
 * 将命名空间前缀与对象逻辑 Key 安全拼接为物理 Key。
 * 当 `prefix` 为空时直接返回规范化后的 `key`；合并后的总长度受 `maxKeyLength` 约束。
 */
export function joinStorageKey(
  prefix: string | undefined,
  key: string,
  options?: NormalizeStorageKeyOptions,
): string {
  const maxKeyLength = resolveMaxKeyLength(options?.maxKeyLength);
  const normalizedPrefix = normalizeStoragePrefix(prefix, options);
  const normalizedKey = normalizeStorageKey(key, options);
  if (normalizedPrefix === "") return normalizedKey;

  const joined = `${normalizedPrefix}/${normalizedKey}`;
  assertStorageByteLength(joined, maxKeyLength, "key");
  return joined;
}

/**
 * 从物理 Key（或物理公共前缀）中剥离命名空间前缀，还原为逻辑 Key。
 * 若物理 Key 不属于该前缀命名空间，返回 `undefined`。
 */
export function stripStoragePrefix(
  physicalKey: string,
  prefix: string | undefined,
  options?: NormalizeStorageKeyOptions,
): string | undefined {
  const normalizedPrefix = normalizeStoragePrefix(prefix, options);
  if (normalizedPrefix === "") return physicalKey;
  const boundary = `${normalizedPrefix}/`;
  if (!physicalKey.startsWith(boundary)) return undefined;
  return physicalKey.slice(boundary.length);
}

/**
 * 根据对象 Key 的扩展名推断常见 MIME 类型；无扩展名或未知扩展名返回 `undefined`。
 */
export function inferContentType(key: string): string | undefined {
  const lastSlash = key.lastIndexOf("/");
  const baseName = lastSlash === -1 ? key : key.slice(lastSlash + 1);
  const lastDot = baseName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === baseName.length - 1) return undefined;
  const ext = baseName.slice(lastDot + 1).toLowerCase();
  return MIME_TYPES[ext];
}
