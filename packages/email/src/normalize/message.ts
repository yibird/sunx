import type { EmailMessage, NormalizedEmailMessage } from "../contracts.ts";
import { EmailValidationError } from "../errors.ts";
import {
  DEFAULT_MAX_ATTACHMENTS,
  DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
  normalizeAttachments,
} from "./attachments.ts";
import {
  EMPTY_ADDRESSES,
  normalizeAddress,
  normalizeAddressList,
  formatAddress,
} from "./address.ts";
import type { NormalizeMessageDefaults, NormalizeMessageLimits } from "./types.ts";
import { assertNoHeaderInjection, assertNoControlChars } from "./validation.ts";
import { normalizeHeaders, mergeHeaders, normalizeTags } from "./headers.ts";
import { isArray, isString } from "@sunxjs/core/internal";

/**
 * 将原始 `EmailMessage` 结合默认配置、附件限制与 `overrideTo` 安全重定向规则，
 * 完整校验并转换为不可变的 `NormalizedEmailMessage`。
 */
export async function normalizeMessage(
  message: EmailMessage,
  defaults: NormalizeMessageDefaults = {},
  limits: NormalizeMessageLimits = {
    maxAttachments: DEFAULT_MAX_ATTACHMENTS,
    maxTotalAttachmentBytes: DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
  },
): Promise<NormalizedEmailMessage> {
  if (typeof message !== "object" || message === null || isArray(message)) {
    throw new EmailValidationError("Email message must be an object.");
  }

  const from = message.from !== undefined ? normalizeAddress(message.from, "from") : defaults.from;
  if (from === undefined) {
    throw new EmailValidationError("Email sender (from) is required.");
  }

  let to = normalizeAddressList(message.to, "to");
  if (to.length === 0) {
    throw new EmailValidationError("At least one recipient (to) is required.");
  }

  let cc = normalizeAddressList(message.cc, "cc");
  let bcc = normalizeAddressList(message.bcc, "bcc");
  const replyTo =
    message.replyTo !== undefined
      ? normalizeAddressList(message.replyTo, "replyTo")
      : (defaults.replyTo ?? EMPTY_ADDRESSES);

  if (!isString(message.subject)) {
    throw new EmailValidationError("Email subject must be a string.");
  }

  assertNoHeaderInjection(message.subject, "subject");
  const subject = message.subject.trim();
  if (subject.length === 0) {
    throw new EmailValidationError("Email subject must not be empty.");
  }

  if (message.text !== undefined && !isString(message.text)) {
    throw new EmailValidationError("Email text body must be a string.");
  }
  if (message.html !== undefined && !isString(message.html)) {
    throw new EmailValidationError("Email html body must be a string.");
  }
  const hasText = message.text !== undefined && message.text.length > 0;
  const hasHtml = message.html !== undefined && message.html.length > 0;
  if (!hasText && !hasHtml) {
    throw new EmailValidationError("Email message must provide at least one of text or html body.");
  }

  let idempotencyKey: string | undefined;
  if (message.idempotencyKey !== undefined) {
    if (!isString(message.idempotencyKey)) {
      throw new EmailValidationError("Email idempotencyKey must be a string.");
    }
    assertNoControlChars(message.idempotencyKey, "idempotencyKey");
    idempotencyKey = message.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new EmailValidationError("Email idempotencyKey must not be empty.");
    }
  }

  if (
    message.signal !== undefined &&
    (typeof message.signal !== "object" ||
      message.signal === null ||
      !("aborted" in message.signal))
  ) {
    throw new EmailValidationError("Email signal must be an AbortSignal.");
  }

  if (
    message.transportOptions !== undefined &&
    (typeof message.transportOptions !== "object" ||
      message.transportOptions === null ||
      isArray(message.transportOptions))
  ) {
    throw new EmailValidationError("Email transportOptions must be a plain object.");
  }

  const messageHeaders = normalizeHeaders(message.headers, "headers");
  let headers = mergeHeaders(defaults.headers, messageHeaders);
  const attachments = await normalizeAttachments(message.attachments, limits);
  const tags = normalizeTags(message.tags);

  // 预发/测试环境安全重定向：强制覆盖收件人，并在自定义头保留原始收件人便于排查。
  if (defaults.overrideTo !== undefined && defaults.overrideTo.length > 0) {
    const originalHeaders: Record<string, string> = {
      "X-Sunx-Original-To": to.map(formatAddress).join(", "),
    };
    if (cc.length > 0) {
      originalHeaders["X-Sunx-Original-Cc"] = cc.map(formatAddress).join(", ");
    }
    if (bcc.length > 0) {
      originalHeaders["X-Sunx-Original-Bcc"] = bcc.map(formatAddress).join(", ");
    }
    headers = mergeHeaders(headers, originalHeaders);
    to = defaults.overrideTo;
    cc = EMPTY_ADDRESSES;
    bcc = EMPTY_ADDRESSES;
  }

  return Object.freeze({
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    ...(message.text === undefined ? {} : { text: message.text }),
    ...(message.html === undefined ? {} : { html: message.html }),
    attachments,
    headers,
    tags,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(message.signal === undefined ? {} : { signal: message.signal }),
    ...(message.transportOptions === undefined
      ? {}
      : { transportOptions: Object.freeze({ ...message.transportOptions }) }),
  });
}
