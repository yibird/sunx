import type {
  EmailAddressInput,
  EmailAttachmentInput,
  EmailMessage,
  EmailTag,
  NormalizedEmailAddress,
  NormalizedEmailAttachment,
  NormalizedEmailMessage,
} from "./contracts.ts";
import { EmailValidationError } from "./errors.ts";

/** 默认单封邮件最大附件个数。 */
export const DEFAULT_MAX_ATTACHMENTS = 20;

/** 默认单封邮件全部附件的总字节上限（25 MiB）。 */
export const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** 禁止出现在任何邮件头或地址字段中的 CRLF 与 NUL 注入字符。 */
// eslint-disable-next-line no-control-regex
const HEADER_INJECTION_PATTERN = /[\r\n\0]/;

/** ASCII 控制字符（0x00–0x1F 与 0x7F）。 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/** RFC 5322 合法邮件头字段名（可打印 ASCII，排除冒号、空白与控制字符）。 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** RFC 5322 显示名需加引号的特殊字符集合（含句点与引号）。 */
const DISPLAY_NAME_QUOTING_PATTERN = /[()<>[\]:;@\\,.".]/;

/** 邮箱本地部分合法字符（兼容 RFC 5322 dot-atom 及非 ASCII 国际化字符）。 */
// eslint-disable-next-line no-control-regex
const LOCAL_PART_PATTERN = /^(?:[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]|[^\x00-\x7f])+$/;

/** 域名标签合法字符（兼容标准 DNS 标签及非 ASCII IDN 标签）。 */
// eslint-disable-next-line no-control-regex
const DOMAIN_LABEL_PATTERN =
  /^(?:[A-Za-z0-9]|[^\x00-\x7f])(?:(?:[A-Za-z0-9-]|[^\x00-\x7f]){0,61}(?:[A-Za-z0-9]|[^\x00-\x7f]))?$/;

/** Base64 格式校验正则（去除空白后长度须为 4 的倍数）。 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** 常见附件扩展名到 MIME 类型的静态映射表。 */
const ATTACHMENT_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  ics: "text/calendar; charset=utf-8",
  eml: "message/rfc822",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
});

const EMPTY_ADDRESSES: readonly NormalizedEmailAddress[] = Object.freeze([]);
const EMPTY_ATTACHMENTS: readonly NormalizedEmailAttachment[] = Object.freeze([]);
const EMPTY_HEADERS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_TAGS: readonly EmailTag[] = Object.freeze([]);
const TEXT_ENCODER = new TextEncoder();

/** 规范化单封邮件时可继承的默认发件与安全重定向配置。 */
export interface NormalizeMessageDefaults {
  readonly from?: NormalizedEmailAddress;
  readonly replyTo?: readonly NormalizedEmailAddress[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly overrideTo?: readonly NormalizedEmailAddress[];
}

/** 规范化单封邮件时的附件安全上限。 */
export interface NormalizeMessageLimits {
  readonly maxAttachments: number;
  readonly maxTotalAttachmentBytes: number;
}

/**
 * 断言字符串不包含邮件头注入字符（`\r`、`\n`、`\0`）；
 * 一旦命中即抛出 `EmailValidationError`（`SXE9002`）。
 */
export function assertNoHeaderInjection(value: string, field: string): void {
  if (typeof value !== "string") {
    throw new EmailValidationError(`Email field "${field}" must be a string.`);
  }
  if (HEADER_INJECTION_PATTERN.test(value)) {
    throw new EmailValidationError(
      `Email field "${field}" must not contain CR, LF, or NUL characters.`,
    );
  }
}

function assertNoControlChars(value: string, field: string): void {
  assertNoHeaderInjection(value, field);
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new EmailValidationError(
      `Email field "${field}" must not contain ASCII control characters.`,
    );
  }
}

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
  if (typeof input === "string") {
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

  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    if (typeof input.address !== "string") {
      throw new EmailValidationError(`Email field "${field}.address" must be a string.`);
    }
    if (input.address.includes("<") || input.address.includes(">")) {
      throw new EmailValidationError(
        `Email field "${field}.address" must be a bare email address without angle brackets.`,
      );
    }
    const address = validateEmailAddressString(input.address, `${field}.address`);

    if (input.name !== undefined) {
      if (typeof input.name !== "string") {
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
  if (Array.isArray(input)) {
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

/** 根据附件文件名扩展名推断常见 MIME 类型，未知扩展名回退 `application/octet-stream`。 */
export function inferAttachmentContentType(filename: string): string {
  const baseName = filename.slice(
    Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\")) + 1,
  );
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return "application/octet-stream";
  }
  const ext = baseName.slice(dotIndex + 1).toLowerCase();
  return ATTACHMENT_MIME_TYPES[ext] ?? "application/octet-stream";
}

/**
 * 将 `Uint8Array`（含非零 `byteOffset` 子视图）零拷贝编码为 Base64 字符串，
 * 避免 `Buffer.from(uint8Array)` 触发整块二进制数据复制。
 */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function decodeBase64Strict(raw: string, field: string): Uint8Array {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    throw new EmailValidationError(`Attachment "${field}" contains invalid base64 content.`);
  }
  const buffer = Buffer.from(compact, "base64");
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
}

async function normalizeAttachmentBytes(
  attachment: EmailAttachmentInput,
  field: string,
): Promise<Uint8Array> {
  const { content, encoding } = attachment;

  if (typeof content === "string") {
    if (encoding === undefined || encoding === "utf8") {
      return TEXT_ENCODER.encode(content);
    }
    if (encoding === "base64") {
      return decodeBase64Strict(content, field);
    }
    throw new EmailValidationError(
      `Attachment "${field}" has unsupported encoding "${String(encoding)}".`,
    );
  }

  if (encoding !== undefined && encoding !== "utf8" && encoding !== "base64") {
    throw new EmailValidationError(
      `Attachment "${field}" has unsupported encoding "${String(encoding)}".`,
    );
  }

  if (content instanceof Uint8Array) {
    return new Uint8Array(content);
  }
  if (content instanceof ArrayBuffer) {
    return new Uint8Array(content.slice(0));
  }
  if (ArrayBuffer.isView(content)) {
    return new Uint8Array(
      content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
    );
  }
  if (typeof Blob !== "undefined" && content instanceof Blob) {
    return new Uint8Array(await content.arrayBuffer());
  }

  throw new EmailValidationError(
    `Attachment "${field}" content must be a string, binary buffer, or Blob.`,
  );
}

/**
 * 校验并规范化邮件附件列表，强制检查附件数量上限与全部附件总字节数上限。
 * 所有附件内容均复制为独立 `Uint8Array` 以避免后续外部修改污染。
 */
export async function normalizeAttachments(
  attachments: readonly EmailAttachmentInput[] | undefined,
  limits: NormalizeMessageLimits = {
    maxAttachments: DEFAULT_MAX_ATTACHMENTS,
    maxTotalAttachmentBytes: DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
  },
): Promise<readonly NormalizedEmailAttachment[]> {
  if (attachments === undefined) {
    return EMPTY_ATTACHMENTS;
  }
  if (!Array.isArray(attachments)) {
    throw new EmailValidationError("Email attachments must be an array.");
  }
  if (attachments.length === 0) {
    return EMPTY_ATTACHMENTS;
  }
  if (attachments.length > limits.maxAttachments) {
    throw new EmailValidationError(
      `Attachment count (${attachments.length}) exceeds maximum allowed (${limits.maxAttachments}).`,
    );
  }

  let totalBytes = 0;
  const result: NormalizedEmailAttachment[] = [];

  for (let i = 0; i < attachments.length; i++) {
    const item = attachments[i];
    const field = `attachments[${i}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new EmailValidationError(`Attachment "${field}" must be an object.`);
    }

    if (typeof item.filename !== "string") {
      throw new EmailValidationError(`Attachment "${field}.filename" must be a string.`);
    }
    assertNoControlChars(item.filename, `${field}.filename`);
    const filename = item.filename.trim();
    if (filename.length === 0) {
      throw new EmailValidationError(`Attachment "${field}.filename" must not be empty.`);
    }

    let contentType: string;
    if (item.contentType !== undefined) {
      if (typeof item.contentType !== "string") {
        throw new EmailValidationError(`Attachment "${field}.contentType" must be a string.`);
      }
      assertNoControlChars(item.contentType, `${field}.contentType`);
      contentType = item.contentType.trim();
      if (contentType.length === 0) {
        throw new EmailValidationError(`Attachment "${field}.contentType" must not be empty.`);
      }
    } else {
      contentType = inferAttachmentContentType(filename);
    }

    let cid: string | undefined;
    if (item.cid !== undefined) {
      if (typeof item.cid !== "string") {
        throw new EmailValidationError(`Attachment "${field}.cid" must be a string.`);
      }
      assertNoControlChars(item.cid, `${field}.cid`);
      const trimmedCid = item.cid.trim();
      if (trimmedCid.length === 0) {
        throw new EmailValidationError(`Attachment "${field}.cid" must not be empty.`);
      }
      cid = trimmedCid;
    }

    const bytes = await normalizeAttachmentBytes(item, field);
    totalBytes += bytes.byteLength;
    if (totalBytes > limits.maxTotalAttachmentBytes) {
      throw new EmailValidationError(
        `Total attachment size (${totalBytes} bytes) exceeds maximum allowed (${limits.maxTotalAttachmentBytes} bytes).`,
      );
    }

    result.push(
      Object.freeze({
        filename,
        content: bytes,
        contentType,
        ...(cid === undefined ? {} : { cid }),
      }),
    );
  }

  return Object.freeze(result);
}

/** 校验并规范化自定义邮件头字典，拒绝非法头名与 CRLF/NUL 头注入。 */
export function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  field = "headers",
): Readonly<Record<string, string>> {
  if (headers === undefined) {
    return EMPTY_HEADERS;
  }
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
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
    if (typeof rawValue !== "string") {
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
  if (!Array.isArray(tags)) {
    throw new EmailValidationError("Email tags must be an array.");
  }
  if (tags.length === 0) {
    return EMPTY_TAGS;
  }

  const result: EmailTag[] = [];
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const field = `tags[${i}]`;
    if (typeof tag !== "object" || tag === null || Array.isArray(tag)) {
      throw new EmailValidationError(`Email tag "${field}" must be an object.`);
    }
    if (typeof tag.name !== "string") {
      throw new EmailValidationError(`Email tag "${field}.name" must be a string.`);
    }
    if (typeof tag.value !== "string") {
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

/** 提取单封已规范化邮件的所有收件人邮箱地址（顺序为 `to`、`cc`、`bcc`）。 */
export function collectRecipientAddresses(message: NormalizedEmailMessage): readonly string[] {
  const addresses: string[] = [];
  for (const recipient of message.to) addresses.push(recipient.address);
  for (const recipient of message.cc) addresses.push(recipient.address);
  for (const recipient of message.bcc) addresses.push(recipient.address);
  return Object.freeze(addresses);
}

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
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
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

  if (typeof message.subject !== "string") {
    throw new EmailValidationError("Email subject must be a string.");
  }
  assertNoHeaderInjection(message.subject, "subject");
  const subject = message.subject.trim();
  if (subject.length === 0) {
    throw new EmailValidationError("Email subject must not be empty.");
  }

  if (message.text !== undefined && typeof message.text !== "string") {
    throw new EmailValidationError("Email text body must be a string.");
  }
  if (message.html !== undefined && typeof message.html !== "string") {
    throw new EmailValidationError("Email html body must be a string.");
  }
  const hasText = message.text !== undefined && message.text.length > 0;
  const hasHtml = message.html !== undefined && message.html.length > 0;
  if (!hasText && !hasHtml) {
    throw new EmailValidationError("Email message must provide at least one of text or html body.");
  }

  let idempotencyKey: string | undefined;
  if (message.idempotencyKey !== undefined) {
    if (typeof message.idempotencyKey !== "string") {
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
      Array.isArray(message.transportOptions))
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
