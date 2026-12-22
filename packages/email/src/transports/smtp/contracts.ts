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
