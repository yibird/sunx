import type {
  EmailSendResult,
  EmailTransport,
  NormalizedEmailAttachment,
  NormalizedEmailMessage,
} from "../contracts.ts";
import { EmailClosedError, EmailConfigurationError, EmailTransportError } from "../errors.ts";
import { collectRecipientAddresses } from "../normalize.ts";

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
  /** 自定义传输器名称，默认 `"memory"`。 */
  readonly name?: string;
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
 * 将已发送邮件以不可变快照形式保存在 `outbox`，并提供按收件人检索与清空方法。
 */
export class MemoryEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #maxMessages: number;
  readonly #outbox: MemoryEmailRecord[] = [];
  #closed = false;

  constructor(options: MemoryEmailTransportOptions = {}) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new EmailConfigurationError("MemoryEmailTransport options must be an object.");
    }
    if (options.name !== undefined) {
      if (typeof options.name !== "string" || options.name.trim().length === 0) {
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
  }

  /** 返回当前已发送邮件快照列表的只读副本。 */
  get outbox(): readonly MemoryEmailRecord[] {
    return Object.freeze([...this.#outbox]);
  }

  /** 返回当前 `outbox` 中的记录条数。 */
  get size(): number {
    return this.#outbox.length;
  }

  /** 返回最近发送的一封邮件快照；为空时返回 `undefined`。 */
  last(): MemoryEmailRecord | undefined {
    return this.#outbox[this.#outbox.length - 1];
  }

  /** 按收件人邮箱（大小写不敏感，匹配 `to`、`cc`、`bcc`）检索已发送邮件。 */
  findByRecipient(address: string): readonly MemoryEmailRecord[] {
    const target = address.trim().toLowerCase();
    if (target.length === 0) {
      return Object.freeze([]);
    }
    const matches = this.#outbox.filter((record) => {
      const { to, cc, bcc } = record.message;
      return (
        to.some((item) => item.address.toLowerCase() === target) ||
        cc.some((item) => item.address.toLowerCase() === target) ||
        bcc.some((item) => item.address.toLowerCase() === target)
      );
    });
    return Object.freeze(matches);
  }

  /** 清空内存发件箱。 */
  clear(): void {
    this.#outbox.length = 0;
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
    const record: MemoryEmailRecord = Object.freeze({
      id,
      sentAt: new Date(),
      message: snapshotMessage(message),
    });
    this.#outbox.push(record);
    if (this.#outbox.length > this.#maxMessages) {
      this.#outbox.splice(0, this.#outbox.length - this.#maxMessages);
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
}
