import { EmailValidationError } from "../errors.ts";
import { isString } from "@sunxjs/core/internal";

/** 禁止出现在任何邮件头或地址字段中的 CRLF 与 NUL 注入字符。 */
// eslint-disable-next-line no-control-regex
const HEADER_INJECTION_PATTERN = /[\r\n\0]/;

/** ASCII 控制字符（0x00–0x1F 与 0x7F）。 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/**
 * 断言字符串不包含邮件头注入字符（`\r`、`\n`、`\0`）；
 * 一旦命中即抛出 `EmailValidationError`。
 */
export function assertNoHeaderInjection(value: string, field: string): void {
  if (!isString(value)) {
    throw new EmailValidationError(`Email field "${field}" must be a string.`);
  }
  if (HEADER_INJECTION_PATTERN.test(value)) {
    throw new EmailValidationError(
      `Email field "${field}" must not contain CR, LF, or NUL characters.`,
    );
  }
}

export function assertNoControlChars(value: string, field: string): void {
  assertNoHeaderInjection(value, field);
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new EmailValidationError(
      `Email field "${field}" must not contain ASCII control characters.`,
    );
  }
}
