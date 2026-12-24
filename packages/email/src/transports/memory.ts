import type {
  EmailSendResult,
  EmailTransport,
  NormalizedEmailAttachment,
  NormalizedEmailMessage,
} from "../contracts.ts";
import { EmailClosedError, EmailConfigurationError, EmailTransportError } from "../errors.ts";
import { collectRecipientAddresses } from "../normalize/address.ts";
import { isArray, isString } from "@sunxjs/core/internal";

/** `MemoryEmailTransport` 记录的单封已发送不可变快照。 */
export interface MemoryEmailRecord {
  /** 生成的内存邮件 ID。 */
  readonly id: string;
  /** 发送完成时间。 */
  readonly sentAt: Date;
  /** 发送时的不可变规范化邮件内容。 */
  readonly message: NormalizedEmailMessage;
}

/** `MemoryEmailTransport` 默认最大保留条数，避免长驻开发/测试进程内存无限增长。 */
const DEFAULT_MAX_MESSAGES = 1_000;

/** `MemoryEmailTransport` 配置选项。 */
export interface MemoryEmailTransportOptions {
  /** 最大保留记录条数；超出时按 FIFO 淘汰最早记录，默认 `1000`，传入 `Infinity` 表示不限制。 */
  readonly maxMessages?: number;
  /** 最大保留总字节数估算上限；超出时按 FIFO 淘汰最早记录，默认 `Infinity`（不限制）。 */
  readonly maxBytes?: number;
  /** 自定义传输器名称，默认 `"memory"`。 */
  readonly name?: string;
}

function estimateMessageBytes(message: NormalizedEmailMessage): number {
  let bytes = Buffer.byteLength(message.subject, "utf8");
  if (message.text !== undefined) bytes += Buffer.byteLength(message.text, "utf8");
  if (message.html !== undefined) bytes += Buffer.byteLength(message.html, "utf8");
  for (const [k, v] of Object.entries(message.headers)) {
    bytes += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8");
  }
  for (const attachment of message.attachments) {
    bytes += attachment.content.byteLength;
  }
  return bytes;
}

function cloneAttachments(
  attachments: readonly NormalizedEmailAttachment[],
): readonly NormalizedEmailAttachment[] {
  if (attachments.length === 0) return attachments;
  return Object.freeze(
    attachments.map((item) =>
      Object.freeze({
        ...item,
        content: new Uint8Array(item.content),
      }),
    ),
  );
}

function snapshotMessage(message: NormalizedEmailMessage): NormalizedEmailMessage {
  return Object.freeze({
    ...message,
    attachments: cloneAttachments(message.attachments),
  });
}

/**
 * 内置内存邮件传输器（零第三方依赖），适用于单元测试与本地开发。
 * 基于环形缓冲区实现 O(1) 写入与 FIFO 淘汰，支持 `maxMessages` 与 `maxBytes` 容量约束。
 */
export class MemoryEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #maxMessages: number;
  readonly #maxBytes: number;
  #ring: Array<MemoryEmailRecord | undefined> = [];
  #sizes: number[] = [];
  #head = 0;
  #count = 0;
  #usedBytes = 0;
  #closed = false;

  constructor(options: MemoryEmailTransportOptions = {}) {
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new EmailConfigurationError("MemoryEmailTransport options must be an object.");
    }
    if (options.name !== undefined) {
      if (!isString(options.name) || options.name.trim().length === 0) {
        throw new EmailConfigurationError("MemoryEmailTransport name must be a non-empty string.");
      }
      this.name = options.name.trim();
    } else {
      this.name = "memory";
    }

    if (options.maxMessages !== undefined) {
      if (
        options.maxMessages !== Number.POSITIVE_INFINITY &&
        (!Number.isInteger(options.maxMessages) || options.maxMessages <= 0)
      ) {
        throw new EmailConfigurationError(
          "MemoryEmailTransport maxMessages must be a positive integer or Infinity.",
        );
      }
      this.#maxMessages = options.maxMessages;
    } else {
      this.#maxMessages = DEFAULT_MAX_MESSAGES;
    }

    if (options.maxBytes !== undefined) {
      if (
        options.maxBytes !== Number.POSITIVE_INFINITY &&
        (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0)
      ) {
        throw new EmailConfigurationError(
          "MemoryEmailTransport maxBytes must be a positive integer or Infinity.",
        );
      }
      this.#maxBytes = options.maxBytes;
    } else {
      this.#maxBytes = Number.POSITIVE_INFINITY;
    }
  }

  /** 返回当前已发送邮件快照列表的只读副本（按 FIFO 时间顺序）。 */
  get outbox(): readonly MemoryEmailRecord[] {
    const items: MemoryEmailRecord[] = [];
    const cap = this.#ring.length;
    for (let i = 0; i < this.#count; i++) {
      items.push(this.#ring[(this.#head + i) % cap]!);
    }
    return Object.freeze(items);
  }

  /** 返回当前 `outbox` 中的记录条数。 */
  get size(): number {
    return this.#count;
  }

  /** 返回当前 `outbox` 占用的估算总字节数。 */
  get usedBytes(): number {
    return this.#usedBytes;
  }

  /** 返回最近发送的一封邮件快照；为空时返回 `undefined`。 */
  last(): MemoryEmailRecord | undefined {
    if (this.#count === 0) return undefined;
    return this.#ring[(this.#head + this.#count - 1) % this.#ring.length];
  }

  /** 按收件人邮箱（大小写不敏感，匹配 `to`、`cc`、`bcc`）检索已发送邮件。 */
  findByRecipient(address: string): readonly MemoryEmailRecord[] {
    const target = address.trim().toLowerCase();
    if (target.length === 0) {
      return Object.freeze([]);
    }
    const matches: MemoryEmailRecord[] = [];
    const cap = this.#ring.length;
    for (let i = 0; i < this.#count; i++) {
      const record = this.#ring[(this.#head + i) % cap]!;
      const { to, cc, bcc } = record.message;
      if (
        to.some((item) => item.address.toLowerCase() === target) ||
        cc.some((item) => item.address.toLowerCase() === target) ||
        bcc.some((item) => item.address.toLowerCase() === target)
      ) {
        matches.push(record);
      }
    }
    return Object.freeze(matches);
  }

  /** 清空内存发件箱。 */
  clear(): void {
    this.#ring = [];
    this.#sizes = [];
    this.#head = 0;
    this.#count = 0;
    this.#usedBytes = 0;
  }

  /** 写入内存发件箱并返回发送结果。 */
  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
    if (message.signal?.aborted) {
      throw new EmailTransportError(this.name, "Email send was aborted.", {
        retryable: false,
        cause: message.signal.reason,
      });
    }

    const id = `mem_${crypto.randomUUID()}`;
    const snap = snapshotMessage(message);
    const record: MemoryEmailRecord = Object.freeze({
      id,
      sentAt: new Date(),
      message: snap,
    });
    const recordBytes =
      this.#maxBytes === Number.POSITIVE_INFINITY ? 0 : estimateMessageBytes(snap);

    if (recordBytes <= this.#maxBytes) {
      this.#pushRecord(record, recordBytes);
      while (this.#count > this.#maxMessages || this.#usedBytes > this.#maxBytes) {
        this.#evictOldest();
      }
    } else {
      // 单条记录自身超过 maxBytes：清空旧记录但不超出字节上限驻留。
      this.clear();
    }

    return Object.freeze({
      id,
      transport: this.name,
      accepted: collectRecipientAddresses(message),
    });
  }

  /** 批量写入内存发件箱并返回对应结果数组。 */
  async sendBatch(
    messages: readonly NormalizedEmailMessage[],
  ): Promise<readonly EmailSendResult[]> {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
    const results: EmailSendResult[] = [];
    for (const message of messages) {
      results.push(await this.send(message));
    }
    return Object.freeze(results);
  }

  /** 校验传输器当前处于打开状态。 */
  async verify(): Promise<void> {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
  }

  /** 标记内存传输器为已关闭（幂等，保留已有 `outbox` 便于关停后断言）。 */
  close(): void {
    this.#closed = true;
  }

  #pushRecord(record: MemoryEmailRecord, recordBytes: number): void {
    if (this.#count === this.#ring.length) {
      if (this.#ring.length < this.#maxMessages) {
        const nextCap =
          this.#maxMessages === Number.POSITIVE_INFINITY
            ? Math.max(16, this.#ring.length * 2)
            : Math.min(this.#maxMessages, Math.max(16, this.#ring.length * 2));
        const nextRing = new Array<MemoryEmailRecord | undefined>(nextCap);
        const nextSizes = new Array<number>(nextCap);
        for (let i = 0; i < this.#count; i++) {
          const oldIndex = (this.#head + i) % (this.#ring.length || 1);
          nextRing[i] = this.#ring[oldIndex];
          nextSizes[i] = this.#sizes[oldIndex]!;
        }
        this.#ring = nextRing;
        this.#sizes = nextSizes;
        this.#head = 0;
      } else {
        this.#evictOldest();
      }
    }
    const tail = (this.#head + this.#count) % this.#ring.length;
    this.#ring[tail] = record;
    this.#sizes[tail] = recordBytes;
    this.#count++;
    this.#usedBytes += recordBytes;
  }

  #evictOldest(): void {
    if (this.#count === 0) return;
    const removedBytes = this.#sizes[this.#head] ?? 0;
    this.#ring[this.#head] = undefined;
    this.#sizes[this.#head] = 0;
    this.#head = (this.#head + 1) % this.#ring.length;
    this.#count--;
    this.#usedBytes = Math.max(0, this.#usedBytes - removedBytes);
  }
}
