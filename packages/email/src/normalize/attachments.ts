import type { EmailAttachmentInput, NormalizedEmailAttachment } from "../contracts.ts";
import { EmailValidationError } from "../errors.ts";
import type { NormalizeMessageLimits } from "./types.ts";
import { assertNoControlChars } from "./validation.ts";
import { isArray, isArrayBuffer, isString, isUint8Array } from "@sunxjs/core/internal";

/** 默认单封邮件最大附件个数。 */
export const DEFAULT_MAX_ATTACHMENTS = 20;

/** 默认单封邮件全部附件的总字节上限（25 MiB）。 */
export const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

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
const EMPTY_ATTACHMENTS: readonly NormalizedEmailAttachment[] = Object.freeze([]);
const TEXT_ENCODER = new TextEncoder();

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

  if (isString(content)) {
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

  if (isUint8Array(content)) {
    return new Uint8Array(content);
  }
  if (isArrayBuffer(content)) {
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
  if (!isArray(attachments)) {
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
    if (typeof item !== "object" || item === null || isArray(item)) {
      throw new EmailValidationError(`Attachment "${field}" must be an object.`);
    }

    if (!isString(item.filename)) {
      throw new EmailValidationError(`Attachment "${field}.filename" must be a string.`);
    }
    assertNoControlChars(item.filename, `${field}.filename`);
    const filename = item.filename.trim();
    if (filename.length === 0) {
      throw new EmailValidationError(`Attachment "${field}.filename" must not be empty.`);
    }

    let contentType: string;
    if (item.contentType !== undefined) {
      if (!isString(item.contentType)) {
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
      if (!isString(item.cid)) {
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
