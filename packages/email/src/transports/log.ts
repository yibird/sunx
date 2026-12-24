import { createLogger, packageLogger, type LogContext, type Logger } from "@sunxjs/core";
import type { EmailSendResult, EmailTransport, NormalizedEmailMessage } from "../contracts.ts";
import { EmailConfigurationError, EmailTransportError } from "../errors.ts";
import { collectRecipientAddresses } from "../normalize/address.ts";
import { isArray, isBoolean, isString } from "@sunxjs/core/internal";

/** `LogEmailTransport` 配置选项。 */
export interface LogEmailTransportOptions {
  /** Core Logger 实例；未提供时自动创建默认 Logger。 */
  readonly logger?: Logger;
  /** 日志输出级别，默认 `"info"`。 */
  readonly level?: "debug" | "info";
  /** 是否在日志上下文中输出完整 `text`/`html` 正文，默认 `false`（仅输出字符长度与摘要）。 */
  readonly includeBody?: boolean;
  /** 自定义传输器名称，默认 `"log"`。 */
  readonly name?: string;
}

const SET_DEFAULT_LOGGER = Symbol.for("sunx:email:setDefaultLogger");

/**
 * 开发期日志邮件传输器：将发送摘要通过 `@sunxjs/core` `Logger` 以结构化事件 `email.log.sent` 输出，
 * 默认不打印完整 HTML/文本正文以避免日志泄露敏感信息。
 */
export class LogEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #hasExplicitLogger: boolean;
  #logger: Logger;
  readonly #level: "debug" | "info";
  readonly #includeBody: boolean;

  constructor(options: LogEmailTransportOptions = {}) {
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new EmailConfigurationError("LogEmailTransport options must be an object.");
    }
    if (options.name !== undefined) {
      if (!isString(options.name) || options.name.trim().length === 0) {
        throw new EmailConfigurationError("LogEmailTransport name must be a non-empty string.");
      }
      this.name = options.name.trim();
    } else {
      this.name = "log";
    }

    const level = options.level ?? "info";
    if (level !== "debug" && level !== "info") {
      throw new EmailConfigurationError('LogEmailTransport level must be "debug" or "info".');
    }
    this.#level = level;

    const includeBody = options.includeBody ?? false;
    if (!isBoolean(includeBody)) {
      throw new EmailConfigurationError("LogEmailTransport includeBody must be a boolean.");
    }
    this.#includeBody = includeBody;

    this.#hasExplicitLogger = options.logger !== undefined;
    this.#logger = packageLogger(options.logger ?? createLogger(), "email");
  }

  /** @internal 未显式配置 logger 时由 `Mailer` 注入统一包级 logger。 */
  [SET_DEFAULT_LOGGER](logger: Logger): void {
    if (!this.#hasExplicitLogger) {
      this.#logger = logger;
    }
  }

  /** 将邮件摘要以结构化日志输出并返回发送结果。 */
  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    if (message.signal?.aborted) {
      throw new EmailTransportError(this.name, "Email send was aborted.", {
        retryable: false,
        cause: message.signal.reason,
      });
    }

    const id = `log_${crypto.randomUUID()}`;
    const accepted = collectRecipientAddresses(message);

    const context: LogContext = {
      event: "email.log.sent",
      id,
      transport: this.name,
      from: message.from.address,
      toCount: message.to.length,
      ccCount: message.cc.length,
      bccCount: message.bcc.length,
      recipientCount: accepted.length,
      subject: message.subject,
      attachmentCount: message.attachments.length,
      textLength: message.text?.length ?? 0,
      htmlLength: message.html?.length ?? 0,
      ...(message.idempotencyKey === undefined ? {} : { idempotencyKey: message.idempotencyKey }),
      ...(this.#includeBody && message.text !== undefined ? { text: message.text } : {}),
      ...(this.#includeBody && message.html !== undefined ? { html: message.html } : {}),
    };

    try {
      if (this.#level === "debug") {
        this.#logger.debug(`Email "${message.subject}" logged.`, context);
      } else {
        this.#logger.info(`Email "${message.subject}" logged.`, context);
      }
    } catch {
      // 日志属于旁路能力，异常不阻断主流程。
    }

    return Object.freeze({
      id,
      transport: this.name,
      accepted,
    });
  }

  /** 日志传输器无需远端建连，校验直接通过。 */
  async verify(): Promise<void> {}
}
