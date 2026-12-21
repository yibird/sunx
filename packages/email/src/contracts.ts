/** 结构化邮件地址对象，包含可选显示名与邮箱地址。 */
export interface EmailAddressObject {
  /** 可选显示名称（例如 `"Sunx 通知"`）。 */
  readonly name?: string;
  /** 标准邮箱地址（例如 `"no-reply@example.com"`）。 */
  readonly address: string;
}

/** 调用方可传入的邮件地址形式：纯字符串、`"显示名 <addr>"` 或结构化对象。 */
export type EmailAddressInput = string | EmailAddressObject;

/** 校验并规范化后的不可变邮件地址对象。 */
export interface NormalizedEmailAddress {
  /** 已去除首尾空白且不含头注入字符的显示名（省略时不存在该属性）。 */
  readonly name?: string;
  /** 已校验的邮箱地址。 */
  readonly address: string;
}

/** 调用方可传入的附件描述。 */
export interface EmailAttachmentInput {
  /** 附件文件名（禁止包含 `\r`、`\n`、`\0` 及控制字符）。 */
  readonly filename: string;
  /** 附件原始内容，支持字符串、二进制视图、`ArrayBuffer` 或 `Blob`。 */
  readonly content: string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob;
  /** 可选 MIME 类型；省略时按 `filename` 扩展名自动推断。 */
  readonly contentType?: string;
  /** 可选内联 Content-ID（用于 HTML 中的 `cid:` 内嵌图片）。 */
  readonly cid?: string;
  /** 当 `content` 为字符串时的解码方式，默认 `"utf8"`；设为 `"base64"` 时按 Base64 解码。 */
  readonly encoding?: "utf8" | "base64";
}

/** 规范化后的不可变附件对象，内容统一转为独立 `Uint8Array`。 */
export interface NormalizedEmailAttachment {
  /** 附件文件名。 */
  readonly filename: string;
  /** 附件二进制内容副本。 */
  readonly content: Uint8Array;
  /** 规范化后的 MIME 类型。 */
  readonly contentType: string;
  /** 可选内联 Content-ID。 */
  readonly cid?: string;
}

/** 邮件业务标签键值对（供支持标签统计的传输层使用，如 Resend、Webhook）。 */
export interface EmailTag {
  /** 标签名。 */
  readonly name: string;
  /** 标签值。 */
  readonly value: string;
}

/** 邮件正文负载：必须至少提供 `text` 或 `html` 之一。 */
export type EmailBody =
  | {
      /** 纯文本正文；与 `html` 至少提供一个。 */
      readonly text: string;
      /** HTML 正文；与 `text` 至少提供一个。 */
      readonly html?: string;
    }
  | {
      /** 纯文本正文；与 `html` 至少提供一个。 */
      readonly text?: string;
      /** HTML 正文；与 `text` 至少提供一个。 */
      readonly html: string;
    };

/** 待发邮件公共元数据字段。 */
export interface EmailMessageBase {
  /** 发件人；省略时回退到 `MailerOptions.from`。 */
  readonly from?: EmailAddressInput;
  /** 主收件人（单个或多个，至少一个）。 */
  readonly to: EmailAddressInput | readonly EmailAddressInput[];
  /** 抄送收件人。 */
  readonly cc?: EmailAddressInput | readonly EmailAddressInput[];
  /** 密送收件人。 */
  readonly bcc?: EmailAddressInput | readonly EmailAddressInput[];
  /** 回复地址；省略时回退到 `MailerOptions.replyTo`。 */
  readonly replyTo?: EmailAddressInput | readonly EmailAddressInput[];
  /** 邮件主题（不可为空，禁止包含 `\r`/`\n`/`\0`）。 */
  readonly subject: string;
  /** 附件列表（受数量与总字节上限约束）。 */
  readonly attachments?: readonly EmailAttachmentInput[];
  /** 自定义邮件头（与默认头合并时单封邮件优先）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 业务标签。 */
  readonly tags?: readonly EmailTag[];
  /** 幂等键（透传给支持的传输层，防止重试重复投递）。 */
  readonly idempotencyKey?: string;
  /** 取消信号，可中断传输请求及重试退避等待。 */
  readonly signal?: AbortSignal;
  /** 透传给具体传输层的扩展选项（例如定时发送参数）。 */
  readonly transportOptions?: Readonly<Record<string, unknown>>;
}

/** 调用方构造待发邮件的消息契约；要求至少提供 `text` 或 `html` 正文之一。 */
export type EmailMessage = EmailMessageBase & EmailBody;

/** `sendTemplate()` 使用的消息参数；`subject`、`text`、`html` 均可选并可覆盖模板输出。 */
export type EmailTemplateMessage = Omit<EmailMessageBase, "subject"> & {
  /** 可选覆盖模板生成的邮件主题。 */
  readonly subject?: string;
  /** 可选覆盖模板生成的纯文本正文。 */
  readonly text?: string;
  /** 可选覆盖模板生成的 HTML 正文。 */
  readonly html?: string;
};

/** 校验并规范化后的不可变邮件消息，供所有 `EmailTransport` 实现统一消费。 */
export interface NormalizedEmailMessage {
  /** 发件人。 */
  readonly from: NormalizedEmailAddress;
  /** 主收件人列表（至少一个）。 */
  readonly to: readonly NormalizedEmailAddress[];
  /** 抄送列表（可能为空）。 */
  readonly cc: readonly NormalizedEmailAddress[];
  /** 密送列表（可能为空）。 */
  readonly bcc: readonly NormalizedEmailAddress[];
  /** 回复地址列表（可能为空）。 */
  readonly replyTo: readonly NormalizedEmailAddress[];
  /** 邮件主题。 */
  readonly subject: string;
  /** 纯文本正文。 */
  readonly text?: string;
  /** HTML 正文。 */
  readonly html?: string;
  /** 规范化后的附件列表。 */
  readonly attachments: readonly NormalizedEmailAttachment[];
  /** 合并后的自定义邮件头（冻结对象）。 */
  readonly headers: Readonly<Record<string, string>>;
  /** 业务标签列表（冻结数组）。 */
  readonly tags: readonly EmailTag[];
  /** 可选幂等键。 */
  readonly idempotencyKey?: string;
  /** 可选取消信号。 */
  readonly signal?: AbortSignal;
  /** 可选传输扩展选项。 */
  readonly transportOptions?: Readonly<Record<string, unknown>>;
}

/** 单封邮件发送成功后的统一结果对象。 */
export interface EmailSendResult {
  /** 传输层返回的邮件唯一标识。 */
  readonly id: string;
  /** 实际执行发送的传输器名称。 */
  readonly transport: string;
  /** 已被传输层接受的收件人邮箱列表。 */
  readonly accepted: readonly string[];
  /** 被传输层拒收的收件人邮箱列表（如有）。 */
  readonly rejected?: readonly string[];
  /** 传输层返回的原始响应对象（供诊断或审计使用）。 */
  readonly response?: unknown;
}

/** 邮件模板渲染输出；要求至少提供 `text` 或 `html` 正文之一。 */
export type EmailTemplateOutput = {
  /** 渲染生成的邮件主题。 */
  readonly subject: string;
  /** 可选模板级自定义邮件头。 */
  readonly headers?: Readonly<Record<string, string>>;
} & EmailBody;

/** 轻量邮件模板渲染函数；可无缝适配 React Email、MJML、Handlebars 或手写函数。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EmailTemplateRenderer<T = any> = (
  data: T,
) => EmailTemplateOutput | Promise<EmailTemplateOutput>;

/** 命名邮件模板映射表。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EmailTemplateMap = Readonly<Record<string, EmailTemplateRenderer<any>>>;

/** 从单个 `EmailTemplateRenderer` 推导其入参数据类型。 */
export type EmailTemplateData<R> = R extends EmailTemplateRenderer<infer D> ? D : unknown;

/** 针对可重试传输错误的指数退避配置。 */
export interface EmailRetryOptions {
  /** 最大尝试次数（含首次调用），默认 `1`（不重试）。 */
  readonly maxAttempts?: number;
  /** 首次重试基础延迟毫秒数，默认 `200`。 */
  readonly delayMs?: number;
  /** 退避延迟上限毫秒数，默认 `5000`。 */
  readonly maxDelayMs?: number;
  /** 是否叠加随机抖动（范围 `[0.5x, 1.0x]`）以避免惊群，默认 `true`。 */
  readonly jitter?: boolean;
}

/** 底层邮件传输器契约；自定义传输实现该接口即可接入 `Mailer`。 */
export interface EmailTransport {
  /** 传输器稳定标识名（例如 `"memory"`、`"log"`、`"resend"`、`"webhook"`、`"smtp"`）。 */
  readonly name: string;
  /** 可选单批最大发送封数（供 `Mailer.sendBatch()` 分片与逐片重试使用）。 */
  readonly maxBatchSize?: number;
  /** 发送单封已规范化邮件。 */
  send(message: NormalizedEmailMessage): Promise<EmailSendResult>;
  /** 可选原生批量发送能力；未实现时由 `Mailer` 按有界并发回退。 */
  sendBatch?(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]>;
  /** 可选连通性/鉴权校验；不支持时省略或抛出 `EmailCapabilityError`。 */
  verify?(): Promise<void>;
  /** 可选资源释放钩子（如关闭 SMTP 连接池）。 */
  close?(): Promise<void> | void;
}

/** `Mailer` 对外暴露的可观测操作名。 */
export type EmailOperation = "send" | "sendBatch" | "verify" | "close";

/** 单次操作结果分类。 */
export type EmailOperationOutcome = "success" | "error";

/** 单次邮件操作的不可变观测快照（不含收件人隐私地址与正文内容）。 */
export interface EmailObservation {
  /** 执行的操作名。 */
  readonly operation: EmailOperation;
  /** 底层传输器名称。 */
  readonly transport: string;
  /** 成功或失败分类。 */
  readonly outcome: EmailOperationOutcome;
  /** 操作总耗时（毫秒）。 */
  readonly durationMs: number;
  /** 涉及的收件人总数（按 `to + cc + bcc` 统计）。 */
  readonly recipientCount?: number;
  /** 涉及的邮件封数。 */
  readonly messageCount?: number;
  /** 操作失败时捕获的错误对象。 */
  readonly error?: unknown;
}

/** 邮件旁路观测器；其同步异常与异步拒绝均由 `Mailer` 隔离，不影响主流程。 */
export interface EmailObserver {
  onOperation?(observation: EmailObservation): void | Promise<void>;
}

/** `onBeforeSend` 钩子接收的待发邮件上下文；可就地写入关联追踪头（如 `X-Request-Id`、`traceparent`）。 */
export interface EmailBeforeSendContext {
  /** 可变邮件头字典；写入的键值对在发送前会经过头名与 CRLF/NUL 安全校验。 */
  readonly headers: Record<string, string>;
  /** 本封邮件的规范化主收件人列表（只读）。 */
  readonly to: readonly NormalizedEmailAddress[];
  /** 本封邮件的规范化主题（只读）。 */
  readonly subject: string;
}

/** 发送前邮件头/链路追踪注入钩子；回调自身异常由 `Mailer` 隔离，不阻断主流程。 */
export type EmailBeforeSendHook = (message: EmailBeforeSendContext) => void;

/** 时钟与延迟抽象，便于在单元测试中实现确定性的重试退避与耗时验证。 */
export interface EmailClock {
  /** 返回当前时间戳（毫秒，对应 `Date.now()`）。 */
  now(): number;
  /** 返回单调递增时钟（毫秒，对应 `performance.now()`）。 */
  monotonicNow(): number;
  /** 等待指定毫秒数；若 `signal` 触发中止则提前拒绝。 */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}
