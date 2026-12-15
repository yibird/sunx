import type { EmailSendResult, EmailTransport, NormalizedEmailMessage } from "../contracts.ts";
import {
  EmailCapabilityError,
  EmailClosedError,
  EmailConfigurationError,
  EmailTransportError,
} from "../errors.ts";
import { collectRecipientAddresses, formatAddress } from "../normalize.ts";

/** 与 nodemailer 兼容的单个附件结构。 */
export interface SmtpMailAttachment {
  readonly filename: string;
  readonly content: Uint8Array;
  readonly contentType: string;
  readonly cid?: string;
}

/** 传给底层 SMTP Transporter `sendMail()` 的规范化选项。 */
export interface SmtpMailOptions {
  readonly from: string;
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly replyTo?: readonly string[];
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
  readonly attachments?: readonly SmtpMailAttachment[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

/** 底层 SMTP `sendMail()` 的最小返回信息契约。 */
export interface SmtpSendInfo {
  readonly messageId?: string;
  readonly accepted?: readonly unknown[];
  readonly rejected?: readonly unknown[];
  readonly response?: unknown;
}

/** 与 nodemailer `Transporter` 兼容的最小结构接口（无需强依赖 `@types/nodemailer`）。 */
export interface SmtpTransporterLike {
  sendMail(mailOptions: SmtpMailOptions): Promise<SmtpSendInfo>;
  verify?(): Promise<unknown>;
  close?(): Promise<void> | void;
}

/** SMTP 账号密码鉴权选项。 */
export interface SmtpAuthOptions {
  readonly user: string;
  readonly pass: string;
}

/** SMTP 连接参数（与 nodemailer 常用配置保持一致）。 */
export interface SmtpConnectionOptions {
  /** SMTP 服务器主机名（例如 `"smtp.example.com"`）。 */
  readonly host?: string;
  /** SMTP 端口（例如 `587`、`465`、`25`）。 */
  readonly port?: number;
  /** 是否使用隐式 TLS（端口 465 通常为 `true`）。 */
  readonly secure?: boolean;
  /** 账号密码认证。 */
  readonly auth?: SmtpAuthOptions;
  /** 是否启用 SMTP 连接池。 */
  readonly pool?: boolean;
  /** 透传给底层 TLS socket 的配置对象。 */
  readonly tls?: Readonly<Record<string, unknown>>;
  /** 连接建立超时毫秒数。 */
  readonly connectionTimeout?: number;
  /** SMTP 握手超时毫秒数。 */
  readonly greetingTimeout?: number;
  /** Socket 空闲超时毫秒数。 */
  readonly socketTimeout?: number;
  /** 可选 SMTP 连接串（例如 `"smtps://user:pass@smtp.example.com:465"`）。 */
  readonly url?: string;
}

/** 构造 `SmtpTransporterLike` 的工厂函数签名。 */
export type SmtpCreateTransport = (
  options: SmtpConnectionOptions | string,
) => SmtpTransporterLike | Promise<SmtpTransporterLike>;

/** `SmtpEmailTransport` 配置选项（子路径 `@sunxjs/email/smtp`，可选 peer `nodemailer`）。 */
export interface SmtpEmailTransportOptions extends SmtpConnectionOptions {
  /** 直接注入已构造的 nodemailer Transporter 实例（默认不接管其 `close()` 生命周期）。 */
  readonly transporter?: SmtpTransporterLike;
  /** 注入自定义工厂（替代延迟 `import("nodemailer")`），便于离线单测或自定义封装。 */
  readonly createTransport?: SmtpCreateTransport;
  /** 是否由 `SmtpEmailTransport.close()` 关闭底层 transporter；默认仅关闭内部创建的实例。 */
  readonly ownsTransporter?: boolean;
  /** 自定义传输器名称，默认 `"smtp"`。 */
  readonly name?: string;
}

/** 可重试的临时性网络/连接错误码集合。 */
const RETRYABLE_SMTP_ERROR_CODES = new Set([
  "ECONNECTION",
  "ETIMEDOUT",
  "ESOCKET",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ETIME",
]);

function extractResponseCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { responseCode?: unknown; response?: unknown };
  if (typeof record.responseCode === "number" && Number.isInteger(record.responseCode)) {
    return record.responseCode;
  }
  if (typeof record.response === "string") {
    const match = /^\s*(\d{3})\b/.exec(record.response);
    if (match?.[1] !== undefined) {
      return Number(match[1]);
    }
  }
  return undefined;
}

function classifySmtpError(
  transportName: string,
  operation: string,
  error: unknown,
): EmailTransportError {
  if (error instanceof EmailTransportError) {
    return error;
  }

  const responseCode = extractResponseCode(error);
  const errorCode =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code.toUpperCase()
      : undefined;

  let retryable = false;
  if (responseCode !== undefined) {
    // SMTP 4xx 属于临时性可重试错误，5xx 属于永久性错误。
    retryable = responseCode >= 400 && responseCode < 500;
  } else if (errorCode !== undefined && RETRYABLE_SMTP_ERROR_CODES.has(errorCode)) {
    retryable = true;
  }

  const detail = error instanceof Error && error.message.length > 0 ? error.message : String(error);
  return new EmailTransportError(transportName, `SMTP ${operation} failed: ${detail}`, {
    retryable,
    ...(responseCode === undefined ? {} : { statusCode: responseCode }),
    cause: error,
  });
}

function normalizeAddressStrings(
  values: readonly unknown[] | undefined,
  fallback: readonly string[],
): readonly string[] {
  if (!Array.isArray(values) || values.length === 0) {
    return fallback;
  }
  const list: string[] = [];
  for (const item of values) {
    if (typeof item === "string" && item.length > 0) {
      list.push(item);
    } else if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as { address?: unknown }).address === "string"
    ) {
      list.push((item as { address: string }).address);
    }
  }
  return list.length > 0 ? Object.freeze(list) : fallback;
}

function extractConnectionOptions(
  options: SmtpEmailTransportOptions,
): SmtpConnectionOptions | string {
  if (options.url !== undefined) {
    return options.url;
  }
  return {
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.secure === undefined ? {} : { secure: options.secure }),
    ...(options.auth === undefined ? {} : { auth: { ...options.auth } }),
    ...(options.pool === undefined ? {} : { pool: options.pool }),
    ...(options.tls === undefined ? {} : { tls: { ...options.tls } }),
    ...(options.connectionTimeout === undefined
      ? {}
      : { connectionTimeout: options.connectionTimeout }),
    ...(options.greetingTimeout === undefined ? {} : { greetingTimeout: options.greetingTimeout }),
    ...(options.socketTimeout === undefined ? {} : { socketTimeout: options.socketTimeout }),
  };
}

function assertPositiveTimeout(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new EmailConfigurationError(`SmtpEmailTransport ${name} must be a positive integer.`);
  }
}

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  transportName: string,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    throw new EmailTransportError(transportName, "SMTP email send was aborted.", {
      retryable: false,
      cause: signal.reason,
    });
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        new EmailTransportError(transportName, "SMTP email send was aborted.", {
          retryable: false,
          cause: signal.reason,
        }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * SMTP 邮件传输器（子路径 `@sunxjs/email/smtp`）：
 * - 按需延迟 `import("nodemailer")`（可选 peer 依赖，未安装时给出清晰安装提示）；
 * - 支持直接注入 `transporter` 或 `createTransport` 工厂以实现 100% 离线单测；
 * - 追踪 transporter 所有权，仅在拥有该实例时于 `close()` 释放连接池；
 * - 自动将 SMTP 4xx 与网络/连接异常归类为 `retryable: true`，将 5xx 归类为 `retryable: false`。
 */
export class SmtpEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #connectionOptions: SmtpConnectionOptions | string;
  readonly #createTransport: SmtpCreateTransport | undefined;
  readonly #ownsTransporter: boolean;
  #transporter: SmtpTransporterLike | undefined;
  #initializing: Promise<SmtpTransporterLike> | undefined;
  #closed = false;

  constructor(options: SmtpEmailTransportOptions) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new EmailConfigurationError("SmtpEmailTransport options must be an object.");
    }

    if (options.name !== undefined) {
      if (typeof options.name !== "string" || options.name.trim().length === 0) {
        throw new EmailConfigurationError("SmtpEmailTransport name must be a non-empty string.");
      }
      this.name = options.name.trim();
    } else {
      this.name = "smtp";
    }

    if (options.transporter !== undefined) {
      if (
        typeof options.transporter !== "object" ||
        options.transporter === null ||
        typeof options.transporter.sendMail !== "function"
      ) {
        throw new EmailConfigurationError(
          "SmtpEmailTransport transporter must implement sendMail().",
        );
      }
      this.#transporter = options.transporter;
      this.#ownsTransporter = options.ownsTransporter ?? false;
    } else {
      if (options.createTransport !== undefined && typeof options.createTransport !== "function") {
        throw new EmailConfigurationError("SmtpEmailTransport createTransport must be a function.");
      }
      const hasHost = typeof options.host === "string" && options.host.trim().length > 0;
      const hasUrl = typeof options.url === "string" && options.url.trim().length > 0;
      if (!hasHost && !hasUrl && options.createTransport === undefined) {
        throw new EmailConfigurationError(
          "SmtpEmailTransport requires host, url, transporter, or createTransport.",
        );
      }
      this.#createTransport = options.createTransport;
      this.#ownsTransporter = options.ownsTransporter ?? true;
    }

    if (options.port !== undefined) {
      if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
        throw new EmailConfigurationError(
          "SmtpEmailTransport port must be an integer between 1 and 65535.",
        );
      }
    }
    if (options.secure !== undefined && typeof options.secure !== "boolean") {
      throw new EmailConfigurationError("SmtpEmailTransport secure must be a boolean.");
    }
    if (options.pool !== undefined && typeof options.pool !== "boolean") {
      throw new EmailConfigurationError("SmtpEmailTransport pool must be a boolean.");
    }
    if (options.auth !== undefined) {
      if (
        typeof options.auth !== "object" ||
        options.auth === null ||
        typeof options.auth.user !== "string" ||
        typeof options.auth.pass !== "string"
      ) {
        throw new EmailConfigurationError(
          "SmtpEmailTransport auth must provide string user and pass.",
        );
      }
    }
    assertPositiveTimeout(options.connectionTimeout, "connectionTimeout");
    assertPositiveTimeout(options.greetingTimeout, "greetingTimeout");
    assertPositiveTimeout(options.socketTimeout, "socketTimeout");

    this.#connectionOptions = extractConnectionOptions(options);
  }

  /** 通过 SMTP 发送单封规范化邮件。 */
  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
    if (message.signal?.aborted) {
      throw new EmailTransportError(this.name, "SMTP email send was aborted.", {
        retryable: false,
        cause: message.signal.reason,
      });
    }

    const transporter = await this.#resolveTransporter();

    const mailOptions: SmtpMailOptions = {
      ...message.transportOptions,
      from: formatAddress(message.from),
      to: message.to.map(formatAddress),
      ...(message.cc.length > 0 ? { cc: message.cc.map(formatAddress) } : {}),
      ...(message.bcc.length > 0 ? { bcc: message.bcc.map(formatAddress) } : {}),
      ...(message.replyTo.length > 0 ? { replyTo: message.replyTo.map(formatAddress) } : {}),
      subject: message.subject,
      ...(message.text === undefined ? {} : { text: message.text }),
      ...(message.html === undefined ? {} : { html: message.html }),
      ...(message.attachments.length > 0
        ? {
            attachments: message.attachments.map((attachment) => ({
              filename: attachment.filename,
              content: attachment.content,
              contentType: attachment.contentType,
              ...(attachment.cid === undefined ? {} : { cid: attachment.cid }),
            })),
          }
        : {}),
      ...(Object.keys(message.headers).length > 0 ? { headers: { ...message.headers } } : {}),
    };

    let info: SmtpSendInfo;
    try {
      info = await raceWithSignal(transporter.sendMail(mailOptions), message.signal, this.name);
    } catch (error) {
      throw classifySmtpError(this.name, "send", error);
    }

    const fallbackAccepted = collectRecipientAddresses(message);
    const accepted = normalizeAddressStrings(info?.accepted, fallbackAccepted);
    const rejected =
      Array.isArray(info?.rejected) && info.rejected.length > 0
        ? normalizeAddressStrings(info.rejected, Object.freeze([]))
        : undefined;
    const id =
      typeof info?.messageId === "string" && info.messageId.trim().length > 0
        ? info.messageId.trim()
        : `smtp_${crypto.randomUUID()}`;

    return Object.freeze({
      id,
      transport: this.name,
      accepted,
      ...(rejected === undefined || rejected.length === 0 ? {} : { rejected }),
      ...(info?.response === undefined ? {} : { response: info.response }),
    });
  }

  /** 校验 SMTP 服务器连通性与认证凭据。 */
  async verify(): Promise<void> {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
    const transporter = await this.#resolveTransporter();
    if (typeof transporter.verify !== "function") {
      throw new EmailCapabilityError("verify", this.name);
    }
    try {
      await transporter.verify();
    } catch (error) {
      throw classifySmtpError(this.name, "verify", error);
    }
  }

  /** 关闭由本传输器创建的 SMTP 连接/连接池（幂等）；外部注入的 transporter 默认不代为关闭。 */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;

    let transporter = this.#transporter;
    if (transporter === undefined && this.#initializing !== undefined) {
      try {
        transporter = await this.#initializing;
      } catch {
        // 初始化失败时无需关闭底层实例。
        return;
      }
    }

    if (
      this.#ownsTransporter &&
      transporter !== undefined &&
      typeof transporter.close === "function"
    ) {
      await transporter.close();
    }
  }

  async #resolveTransporter(): Promise<SmtpTransporterLike> {
    if (this.#transporter !== undefined) {
      return this.#transporter;
    }
    if (this.#initializing === undefined) {
      this.#initializing = this.#createTransporterInstance().finally(() => {
        this.#initializing = undefined;
      });
    }
    const instance = await this.#initializing;
    if (this.#closed) {
      if (this.#ownsTransporter && typeof instance.close === "function") {
        await instance.close();
      }
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
    this.#transporter = instance;
    return instance;
  }

  async #createTransporterInstance(): Promise<SmtpTransporterLike> {
    let factory = this.#createTransport;
    if (factory === undefined) {
      const specifier = "nodemailer";
      let loaded: unknown;
      try {
        loaded = await import(specifier);
      } catch (cause) {
        throw new EmailConfigurationError(
          'Optional peer dependency "nodemailer" is required for SmtpEmailTransport. Install it with: bun add nodemailer',
          { cause },
        );
      }
      const mod = loaded as {
        createTransport?: SmtpCreateTransport;
        default?: { createTransport?: SmtpCreateTransport };
      };
      factory = mod.createTransport ?? mod.default?.createTransport;
      if (typeof factory !== "function") {
        throw new EmailConfigurationError(
          'Loaded "nodemailer" module does not export createTransport().',
        );
      }
    }

    const transporter = await factory(this.#connectionOptions);
    if (
      typeof transporter !== "object" ||
      transporter === null ||
      typeof transporter.sendMail !== "function"
    ) {
      throw new EmailConfigurationError(
        "SmtpEmailTransport createTransport() must return an object implementing sendMail().",
      );
    }
    return transporter;
  }
}
