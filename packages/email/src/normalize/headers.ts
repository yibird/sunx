import type { EmailTag } from "../contracts.ts";
import { EmailValidationError } from "../errors.ts";
import { assertNoHeaderInjection, assertNoControlChars } from "./validation.ts";
import { isArray, isString } from "@sunxjs/core/internal";

/** RFC 5322 合法邮件头字段名（可打印 ASCII，排除冒号、空白与控制字符）。 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const EMPTY_HEADERS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_TAGS: readonly EmailTag[] = Object.freeze([]);

/** 校验并规范化自定义邮件头字典，拒绝非法头名与 CRLF/NUL 头注入。 */
export function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  field = "headers",
): Readonly<Record<string, string>> {
  if (headers === undefined) {
    return EMPTY_HEADERS;
  }
  if (typeof headers !== "object" || headers === null || isArray(headers)) {
    throw new EmailValidationError(`Email field "${field}" must be an object.`);
  }

  const entries = Object.entries(headers);
  if (entries.length === 0) {
    return EMPTY_HEADERS;
  }

  const normalized: Record<string, string> = {};
  const seenLower = new Map<string, string>();
  for (const [rawKey, rawValue] of entries) {
    assertNoControlChars(rawKey, `${field}.${rawKey}`);
    const key = rawKey.trim();
    if (key.length === 0 || !HEADER_NAME_PATTERN.test(key)) {
      throw new EmailValidationError(`Email header name "${rawKey}" is invalid.`);
    }
    if (!isString(rawValue)) {
      throw new EmailValidationError(`Email header "${key}" value must be a string.`);
    }
    assertNoHeaderInjection(rawValue, `${field}.${key}`);

    const lower = key.toLowerCase();
    const prevKey = seenLower.get(lower);
    if (prevKey !== undefined && prevKey !== key) {
      delete normalized[prevKey];
    }
    seenLower.set(lower, key);
    normalized[key] = rawValue;
  }

  return Object.freeze(normalized);
}

/** 大小写不敏感合并两组已校验邮件头（后者覆盖前者同名头）。 */
export function mergeHeaders(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const baseEntries = base ? Object.entries(base) : [];
  const overrideEntries = override ? Object.entries(override) : [];
  if (baseEntries.length === 0 && overrideEntries.length === 0) {
    return EMPTY_HEADERS;
  }
  if (overrideEntries.length === 0 && base !== undefined && Object.isFrozen(base)) {
    return base;
  }
  if (baseEntries.length === 0 && override !== undefined && Object.isFrozen(override)) {
    return override;
  }

  const merged: Record<string, string> = {};
  const keyByLower = new Map<string, string>();

  for (const [key, value] of baseEntries) {
    merged[key] = value;
    keyByLower.set(key.toLowerCase(), key);
  }
  for (const [key, value] of overrideEntries) {
    const lower = key.toLowerCase();
    const existing = keyByLower.get(lower);
    if (existing !== undefined && existing !== key) {
      delete merged[existing];
    }
    keyByLower.set(lower, key);
    merged[key] = value;
  }

  return Object.freeze(merged);
}

/** 校验并规范化邮件业务标签数组。 */
export function normalizeTags(tags: readonly EmailTag[] | undefined): readonly EmailTag[] {
  if (tags === undefined) {
    return EMPTY_TAGS;
  }
  if (!isArray(tags)) {
    throw new EmailValidationError("Email tags must be an array.");
  }
  if (tags.length === 0) {
    return EMPTY_TAGS;
  }

  const result: EmailTag[] = [];
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const field = `tags[${i}]`;
    if (typeof tag !== "object" || tag === null || isArray(tag)) {
      throw new EmailValidationError(`Email tag "${field}" must be an object.`);
    }
    if (!isString(tag.name)) {
      throw new EmailValidationError(`Email tag "${field}.name" must be a string.`);
    }
    if (!isString(tag.value)) {
      throw new EmailValidationError(`Email tag "${field}.value" must be a string.`);
    }
    assertNoControlChars(tag.name, `${field}.name`);
    assertNoHeaderInjection(tag.value, `${field}.value`);
    const name = tag.name.trim();
    const value = tag.value.trim();
    if (name.length === 0) {
      throw new EmailValidationError(`Email tag "${field}.name" must not be empty.`);
    }
    if (value.length === 0) {
      throw new EmailValidationError(`Email tag "${field}.value" must not be empty.`);
    }
    result.push(Object.freeze({ name, value }));
  }

  return Object.freeze(result);
}
