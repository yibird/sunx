import type { Logger } from "@sunxjs/core";
import type {
  EmailAddressInput,
  EmailBeforeSendHook,
  EmailClock,
  EmailObserver,
  EmailRetryOptions,
  EmailTemplateMap,
  EmailTemplateRenderer,
  EmailTransport,
} from "../contracts.ts";
import type { NormalizeMessageDefaults, NormalizeMessageLimits } from "../normalize/types.ts";
import type { EmailTemplateRegistry } from "../template.ts";

export const DEFAULT_RETRY_MAX_ATTEMPTS = 1;
export const DEFAULT_RETRY_DELAY_MS = 200;
export const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;
export const DEFAULT_BATCH_CONCURRENCY = 5;
export const SET_DEFAULT_LOGGER = Symbol.for("sunx:email:setDefaultLogger");
export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/** `Mailer` 核心门面配置选项；支持按 `templates` 保留模板名与数据结构类型。 */
export interface MailerOptions<Templates extends EmailTemplateMap = EmailTemplateMap> {
  /** 底层邮件传输器；省略时自动创建并拥有一个 `MemoryEmailTransport`。 */
  readonly transport?: EmailTransport;
  /** 是否由 `Mailer.close()` 接管底层传输器的关闭生命周期；默认仅接管内部自动创建的传输器。 */
  readonly ownsTransport?: boolean;
  /** 默认发件人（单封邮件未显式指定 `from` 时回退使用）。 */
  readonly from?: EmailAddressInput;
  /** 默认回复地址（单封邮件未显式指定 `replyTo` 时回退使用）。 */
  readonly replyTo?: EmailAddressInput | readonly EmailAddressInput[];
  /** 默认自定义邮件头（单封邮件同名头优先生效）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * 预发/测试环境安全重定向收件人：
   * 强制替换所有外发邮件的 `to`、清空 `cc`/`bcc`，并在 `X-Sunx-Original-*` 邮件头中保留原始收件人。
   */
  readonly overrideTo?: EmailAddressInput | readonly EmailAddressInput[];
  /** 初始注册的命名模板映射。 */
  readonly templates?: Templates;
  /** 单封邮件最大附件数量，默认 `20`。 */
  readonly maxAttachments?: number;
  /** 单封邮件所有附件合计最大字节数，默认 `25 MiB`。 */
  readonly maxTotalAttachmentBytes?: number;
  /** 针对可重试传输错误（`EmailTransportError.retryable === true`）的指数退避重试配置。 */
  readonly retry?: EmailRetryOptions;
  /** 传输器未实现 `sendBatch()` 时的回退并发度，默认 `5`。 */
  readonly batchConcurrency?: number;
  /** 旁路观测钩子；同步异常与异步拒绝均会被隔离。 */
  readonly observer?: EmailObserver;
  /** 多个旁路观测钩子（与 `observer` 合并执行）；每个观测器的同步异常与异步拒绝均独立隔离。 */
  readonly observers?: readonly EmailObserver[];
  /**
   * 发送前邮件头/链路追踪注入钩子：在消息规范化完成后、底层传输前调用，
   * 可向 `message.headers` 注入 `X-Request-Id`、`traceparent` 等追踪关联头。
   * 回调自身异常会被隔离并回退原始邮件头；写入的头名与头值仍受 CRLF/NUL 安全校验约束。
   */
  readonly onBeforeSend?: EmailBeforeSendHook;
  /** Core Logger 实例；通过 `packageLogger(logger, "email")` 单次包装，省略时默认静默。 */
  readonly logger?: Logger;
  /** 时钟与休眠抽象（用于确定性重试单元测试）；默认使用系统时钟。 */
  readonly clock?: EmailClock;
}

export interface NormalizedRetryConfig {
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly maxDelayMs: number;
  readonly jitter: boolean;
}

/** @internal 经单次急切校验与规范化后的配置快照，供 `createMailer()` 与 `EmailModule` 共享。 */
export interface PreparedMailerOptions {
  readonly transport: EmailTransport | undefined;
  readonly ownsTransport: boolean | undefined;
  readonly defaults: NormalizeMessageDefaults;
  readonly limits: NormalizeMessageLimits;
  readonly retry: NormalizedRetryConfig;
  readonly batchConcurrency: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly templateEntries: readonly (readonly [string, EmailTemplateRenderer<any>])[];
  readonly observers: readonly EmailObserver[];
  readonly onBeforeSend: EmailBeforeSendHook | undefined;
  readonly logger: Logger | undefined;
  readonly clock: EmailClock;
}

export interface InternalMailerConfig {
  readonly transport: EmailTransport;
  readonly ownsTransport: boolean;
  readonly defaults: NormalizeMessageDefaults;
  readonly limits: NormalizeMessageLimits;
  readonly retry: NormalizedRetryConfig;
  readonly batchConcurrency: number;
  readonly templates: EmailTemplateRegistry;
  readonly observers: readonly EmailObserver[];
  readonly onBeforeSend: EmailBeforeSendHook | undefined;
  readonly logger: Logger;
  readonly clock: EmailClock;
}

/** 基于系统时钟与 `AbortSignal` 的默认 `EmailClock` 实现。 */
export const systemEmailClock: EmailClock = Object.freeze({
  now: () => Date.now(),
  monotonicNow: () => performance.now(),
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Sleep aborted."));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new Error("Sleep aborted."));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  },
});
