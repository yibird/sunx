/**
 * 稳定错误码；发布后不重命名、不复用。`SXE9xxx` 归 `@sunx/email`。
 * 调用方应使用 `code` 或 `instanceof` 分类，不要解析消息文本。
 */
export const EMAIL_ERROR_CODES = Object.freeze({
  Email: "SXE9000",
  Configuration: "SXE9001",
  Validation: "SXE9002",
  Transport: "SXE9003",
  Template: "SXE9004",
  Closed: "SXE9005",
  Capability: "SXE9006",
} as const);

/** `@sunx/email` 全部错误码联合类型。 */
export type EmailErrorCode = (typeof EMAIL_ERROR_CODES)[keyof typeof EMAIL_ERROR_CODES];

/** `EmailTransportError` 构造选项。 */
export interface EmailTransportErrorOptions extends ErrorOptions {
  /** 是否属于可重试的临时性传输故障（如 HTTP 429/5xx、SMTP 4xx、网络超时），默认 `false`。 */
  readonly retryable?: boolean;
  /** 底层协议状态码（如 HTTP 状态码或 SMTP 响应码）。 */
  readonly statusCode?: number;
}

/** 所有邮件模块错误的基类；`cause` 保留底层传输或渲染错误。 */
export class EmailError extends Error {
  readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Email;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmailError";
  }
}

/** 配置选项、默认地址、重试参数或传输实例不合法时抛出。 */
export class EmailConfigurationError extends EmailError {
  override readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Configuration;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmailConfigurationError";
  }
}

/** 地址格式非法、检测到 CRLF/NUL 头注入、缺少收件人/正文或附件超限时抛出。 */
export class EmailValidationError extends EmailError {
  override readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Validation;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmailValidationError";
  }
}

/** 底层邮件传输失败时抛出，保留 `transport`、`retryable`、`statusCode` 与 `cause`。 */
export class EmailTransportError extends EmailError {
  override readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Transport;
  /** 发生错误的传输器名称。 */
  readonly transport: string;
  /** 是否属于可重试的临时性传输故障。 */
  readonly retryable: boolean;
  /** 可选协议状态码（例如 HTTP 429/503 或 SMTP 421/550）。 */
  readonly statusCode?: number;

  constructor(transport: string, message: string, options?: EmailTransportErrorOptions) {
    super(message, options);
    this.name = "EmailTransportError";
    this.transport = transport;
    this.retryable = options?.retryable ?? false;
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
  }
}

/** 模板未注册、模板渲染异常或渲染返回值非法时抛出。 */
export class EmailTemplateError extends EmailError {
  override readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Template;

  constructor(
    /** 触发错误的模板名称。 */
    readonly template: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "EmailTemplateError";
  }
}

/** 在已关闭的 `Mailer` 或传输器上执行发送或校验操作时抛出。 */
export class EmailClosedError extends EmailError {
  override readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Closed;

  constructor(message = "Mailer is closed.", options?: ErrorOptions) {
    super(message, options);
    this.name = "EmailClosedError";
  }
}

/** 传输层不支持所请求能力（例如未实现 `verify()`）时抛出。 */
export class EmailCapabilityError extends EmailError {
  override readonly code: EmailErrorCode = EMAIL_ERROR_CODES.Capability;

  constructor(
    /** 缺失的能力名称。 */
    readonly capability: string,
    /** 目标传输器名称。 */
    readonly transport: string,
    options?: ErrorOptions,
  ) {
    super(`Email transport "${transport}" does not support capability "${capability}".`, options);
    this.name = "EmailCapabilityError";
  }
}
