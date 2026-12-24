import type {
  EmailAddressInput,
  NormalizedEmailAddress,
  NormalizedEmailMessage,
} from "../contracts.ts";
import { EmailValidationError } from "../errors.ts";
import { assertNoHeaderInjection, assertNoControlChars } from "./validation.ts";
import { isArray, isObject, isString } from "@sunxjs/core/internal";

/** RFC 5322 显示名需加引号的特殊字符集合（含句点与引号）。 */
const DISPLAY_NAME_QUOTING_PATTERN = /[()<>[\]:;@\\,.".]/;

/** 邮箱本地部分合法字符（兼容 RFC 5322 dot-atom 及非 ASCII 国际化字符）。 */
// eslint-disable-next-line no-control-regex
const LOCAL_PART_PATTERN = /^(?:[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]|[^\x00-\x7f])+$/;

/** 域名标签合法字符（兼容标准 DNS 标签及非 ASCII IDN 标签）。 */
// eslint-disable-next-line no-control-regex
const DOMAIN_LABEL_PATTERN =
  /^(?:[A-Za-z0-9]|[^\x00-\x7f])(?:(?:[A-Za-z0-9-]|[^\x00-\x7f]){0,61}(?:[A-Za-z0-9]|[^\x00-\x7f]))?$/;

export const EMPTY_ADDRESSES: readonly NormalizedEmailAddress[] = Object.freeze([]);

function validateEmailAddressString(address: string, field: string): string {
  assertNoControlChars(address, field);
  const trimmed = address.trim();
  if (trimmed.length === 0) {
    throw new EmailValidationError(`Email address "${field}" must not be empty.`);
  }
  if (trimmed.length > 320 || /\s/.test(trimmed)) {
    throw new EmailValidationError(`Email address "${field}" is not a valid email address.`);
  }

  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) {
    throw new EmailValidationError(`Email address "${field}" must contain a single "@".`);
  }

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);

  if (
    local.length === 0 ||
    local.length > 64 ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !LOCAL_PART_PATTERN.test(local)
  ) {
    throw new EmailValidationError(`Email address "${field}" has an invalid local part.`);
  }

  if (domain.length === 0 || domain.length > 253 || !domain.includes(".")) {
    throw new EmailValidationError(`Email address "${field}" has an invalid domain.`);
  }

  const labels = domain.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !DOMAIN_LABEL_PATTERN.test(label)) {
      throw new EmailValidationError(`Email address "${field}" has an invalid domain label.`);
    }
  }

  const tld = labels[labels.length - 1];
  if (tld === undefined || tld.length < 2 || /^\d+$/.test(tld)) {
    throw new EmailValidationError(`Email address "${field}" has an invalid top-level domain.`);
  }

  return trimmed;
}

function unquoteDisplayName(rawName: string, field: string): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      throw new EmailValidationError(`Email display name in "${field}" has unmatched quotes.`);
    }
    const inner = trimmed.slice(1, -1);
    let result = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === "\\") {
        const next = inner[i + 1];
        if (next === undefined) {
          throw new EmailValidationError(`Email display name in "${field}" has a trailing escape.`);
        }
        result += next;
        i++;
      } else if (ch === '"') {
        throw new EmailValidationError(
          `Email display name in "${field}" contains unescaped quotes.`,
        );
      } else {
        result += ch;
      }
    }
    return result.trim();
  }
  return trimmed;
}

/**
 * 解析并规范化单个邮件地址输入（支持纯邮箱、`"显示名 <addr>"` 与 `{ name?, address }`）。
 * 返回冻结的 `NormalizedEmailAddress`。
 */
export function normalizeAddress(
  input: EmailAddressInput,
  field = "address",
): NormalizedEmailAddress {
  if (isString(input)) {
    assertNoHeaderInjection(input, field);
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      throw new EmailValidationError(`Email address "${field}" must not be empty.`);
    }

    if (trimmed.includes("<") || trimmed.includes(">")) {
      const match = /^(.*?)\s*<([^<>]+)>$/.exec(trimmed);
      if (!match) {
        throw new EmailValidationError(`Email address "${field}" has malformed angle brackets.`);
      }
      const rawName = match[1] ?? "";
      const rawAddress = match[2] ?? "";
      const address = validateEmailAddressString(rawAddress, field);
      const name = unquoteDisplayName(rawName, field);
      if (name.length > 0) {
        assertNoHeaderInjection(name, `${field}.name`);
        return Object.freeze({ name, address });
      }
      return Object.freeze({ address });
    }

    const address = validateEmailAddressString(trimmed, field);
    return Object.freeze({ address });
  }

  if (isObject(input) && !isArray(input)) {
    if (!isString(input.address)) {
      throw new EmailValidationError(`Email field "${field}.address" must be a string.`);
    }
    if (input.address.includes("<") || input.address.includes(">")) {
      throw new EmailValidationError(
        `Email field "${field}.address" must be a bare email address without angle brackets.`,
      );
    }
    const address = validateEmailAddressString(input.address, `${field}.address`);

    if (input.name !== undefined) {
      if (!isString(input.name)) {
        throw new EmailValidationError(`Email field "${field}.name" must be a string.`);
      }
      assertNoHeaderInjection(input.name, `${field}.name`);
      const name = input.name.trim();
      if (name.length > 0) {
        return Object.freeze({ name, address });
      }
    }
    return Object.freeze({ address });
  }

  throw new EmailValidationError(`Email field "${field}" must be a string or address object.`);
}

/** 解析并规范化单个或数组形式的邮件地址列表，返回冻结数组。 */
export function normalizeAddressList(
  input: EmailAddressInput | readonly EmailAddressInput[] | undefined,
  field: string,
): readonly NormalizedEmailAddress[] {
  if (input === undefined) {
    return EMPTY_ADDRESSES;
  }
  if (isArray(input)) {
    if (input.length === 0) {
      return EMPTY_ADDRESSES;
    }
    const items: NormalizedEmailAddress[] = [];
    for (let i = 0; i < input.length; i++) {
      items.push(normalizeAddress(input[i] as EmailAddressInput, `${field}[${i}]`));
    }
    return Object.freeze(items);
  }
  return Object.freeze([normalizeAddress(input as EmailAddressInput, field)]);
}

/**
 * 将规范化地址格式化为符合 RFC 5322 的字符串。
 * 当显示名包含特殊字符（逗号、引号、句点、尖括号等）时自动转义并加双引号。
 */
export function formatAddress(address: NormalizedEmailAddress): string {
  if (address.name === undefined || address.name.length === 0) {
    return address.address;
  }
  if (DISPLAY_NAME_QUOTING_PATTERN.test(address.name)) {
    const escaped = address.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${address.address}>`;
  }
  return `${address.name} <${address.address}>`;
}

/** 提取单封已规范化邮件的所有收件人邮箱地址（顺序为 `to`、`cc`、`bcc`）。 */
export function collectRecipientAddresses(message: NormalizedEmailMessage): readonly string[] {
  const addresses: string[] = [];
  for (const recipient of message.to) addresses.push(recipient.address);
  for (const recipient of message.cc) addresses.push(recipient.address);
  for (const recipient of message.bcc) addresses.push(recipient.address);
  return Object.freeze(addresses);
}
