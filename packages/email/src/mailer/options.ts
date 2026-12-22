import type { Logger } from "@sunxjs/core";
import { isNonNegativeInteger, isPositiveInteger } from "@sunxjs/core/internal";
import type {
  EmailAddressInput,
  EmailBeforeSendHook,
  EmailClock,
  EmailObserver,
  EmailRetryOptions,
  EmailTemplateMap,
  EmailTemplateRenderer,
  EmailTransport,
  NormalizedEmailAddress,
} from "../contracts.ts";
import { EmailConfigurationError } from "../errors.ts";
import {
  DEFAULT_MAX_ATTACHMENTS,
  DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
  normalizeAddress,
  normalizeAddressList,
  normalizeHeaders,
  type NormalizeMessageDefaults,
  type NormalizeMessageLimits,
} from "../normalize.ts";
import { validateTemplateEntry, type EmailTemplateRegistry } from "../template.ts";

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

function assertPositiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!isPositiveInteger(resolved)) {
    throw new EmailConfigurationError(`${name} must be a positive integer.`);
  }
  return resolved;
}

function assertNonNegativeInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!isNonNegativeInteger(resolved)) {
    throw new EmailConfigurationError(`${name} must be a non-negative integer.`);
  }
  return resolved;
}

function assertTransport(transport: EmailTransport): void {
  if (typeof transport !== "object" || transport === null) {
    throw new EmailConfigurationError(
      "Email transport must be an object implementing EmailTransport.",
    );
  }
  if (typeof transport.name !== "string" || transport.name.trim().length === 0) {
    throw new EmailConfigurationError("Email transport must expose a non-empty string name.");
  }
  if (typeof transport.send !== "function") {
    throw new EmailConfigurationError(`Email transport "${transport.name}" must implement send().`);
  }
  if (transport.sendBatch !== undefined && typeof transport.sendBatch !== "function") {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" sendBatch must be a function.`,
    );
  }
  if (transport.verify !== undefined && typeof transport.verify !== "function") {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" verify must be a function.`,
    );
  }
  if (transport.close !== undefined && typeof transport.close !== "function") {
    throw new EmailConfigurationError(
      `Email transport "${transport.name}" close must be a function.`,
    );
  }
}

function assertClock(clock: EmailClock): void {
  if (
    typeof clock !== "object" ||
    clock === null ||
    typeof clock.now !== "function" ||
    typeof clock.monotonicNow !== "function" ||
    typeof clock.sleep !== "function"
  ) {
    throw new EmailConfigurationError(
      "Email clock must implement now(), monotonicNow(), and sleep().",
    );
  }
}

function normalizeRetryConfig(retry: EmailRetryOptions | undefined): NormalizedRetryConfig {
  if (retry === undefined) {
    return Object.freeze({
      maxAttempts: DEFAULT_RETRY_MAX_ATTEMPTS,
      delayMs: DEFAULT_RETRY_DELAY_MS,
      maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
      jitter: true,
    });
  }
  if (typeof retry !== "object" || retry === null || Array.isArray(retry)) {
    throw new EmailConfigurationError("Mailer retry options must be an object.");
  }

  const maxAttempts = assertPositiveInteger(
    retry.maxAttempts,
    DEFAULT_RETRY_MAX_ATTEMPTS,
    "retry.maxAttempts",
  );
  const delayMs = assertNonNegativeInteger(retry.delayMs, DEFAULT_RETRY_DELAY_MS, "retry.delayMs");
  const defaultMaxDelay = Math.max(DEFAULT_RETRY_MAX_DELAY_MS, delayMs);
  const maxDelayMs = assertNonNegativeInteger(
    retry.maxDelayMs,
    defaultMaxDelay,
    "retry.maxDelayMs",
  );
  if (maxDelayMs < delayMs) {
    throw new EmailConfigurationError(
      "retry.maxDelayMs must be greater than or equal to retry.delayMs.",
    );
  }
  const jitter = retry.jitter ?? true;
  if (typeof jitter !== "boolean") {
    throw new EmailConfigurationError("retry.jitter must be a boolean.");
  }

  return Object.freeze({
    maxAttempts,
    delayMs,
    maxDelayMs,
    jitter,
  });
}

function assertObserver(observer: EmailObserver, label: string): void {
  if (typeof observer !== "object" || observer === null || Array.isArray(observer)) {
    throw new EmailConfigurationError(`Mailer ${label} must be an object.`);
  }
  if (observer.onOperation !== undefined && typeof observer.onOperation !== "function") {
    throw new EmailConfigurationError(`Mailer ${label}.onOperation must be a function.`);
  }
}

/**
 * 单次完成 `MailerOptions` 的急切校验与规范化（不创建默认传输器与 Logger 包装），
 * 供 `EmailModule.forRoot()` / `forRootAsync()` 与 `createMailer()` 共享，避免重复校验与规范化。
 */
export function prepareMailerOptions(options: MailerOptions): PreparedMailerOptions {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new EmailConfigurationError("Mailer options must be an object.");
  }

  if (options.transport !== undefined) {
    assertTransport(options.transport);
  }
  if (options.ownsTransport !== undefined && typeof options.ownsTransport !== "boolean") {
    throw new EmailConfigurationError("Mailer ownsTransport must be a boolean.");
  }

  let from: NormalizedEmailAddress | undefined;
  if (options.from !== undefined) {
    try {
      from = normalizeAddress(options.from, "from");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid default sender (from) address.", { cause });
    }
  }

  let replyTo: readonly NormalizedEmailAddress[] | undefined;
  if (options.replyTo !== undefined) {
    try {
      replyTo = normalizeAddressList(options.replyTo, "replyTo");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid default replyTo address.", { cause });
    }
  }

  let headers: Readonly<Record<string, string>> | undefined;
  if (options.headers !== undefined) {
    try {
      headers = normalizeHeaders(options.headers, "headers");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid default headers.", { cause });
    }
  }

  let overrideTo: readonly NormalizedEmailAddress[] | undefined;
  if (options.overrideTo !== undefined) {
    try {
      overrideTo = normalizeAddressList(options.overrideTo, "overrideTo");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid overrideTo address.", { cause });
    }
    if (overrideTo.length === 0) {
      throw new EmailConfigurationError("overrideTo must contain at least one recipient address.");
    }
  }

  const maxAttachments = assertPositiveInteger(
    options.maxAttachments,
    DEFAULT_MAX_ATTACHMENTS,
    "maxAttachments",
  );
  const maxTotalAttachmentBytes = assertPositiveInteger(
    options.maxTotalAttachmentBytes,
    DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
    "maxTotalAttachmentBytes",
  );
  const retry = normalizeRetryConfig(options.retry);
  const batchConcurrency = assertPositiveInteger(
    options.batchConcurrency,
    DEFAULT_BATCH_CONCURRENCY,
    "batchConcurrency",
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const templateMap = new Map<string, EmailTemplateRenderer<any>>();
  if (options.templates !== undefined) {
    if (
      typeof options.templates !== "object" ||
      options.templates === null ||
      Array.isArray(options.templates)
    ) {
      throw new EmailConfigurationError("Mailer templates must be a plain object.");
    }
    for (const [name, renderer] of Object.entries(options.templates)) {
      templateMap.set(validateTemplateEntry(name, renderer), renderer);
    }
  }

  const activeObservers: EmailObserver[] = [];
  if (options.observer !== undefined) {
    assertObserver(options.observer, "observer");
    if (options.observer.onOperation !== undefined) {
      activeObservers.push(options.observer);
    }
  }
  if (options.observers !== undefined) {
    if (!Array.isArray(options.observers)) {
      throw new EmailConfigurationError("Mailer observers must be an array.");
    }
    for (let i = 0; i < options.observers.length; i++) {
      const obs = options.observers[i]!;
      assertObserver(obs, `observers[${i}]`);
      if (obs.onOperation !== undefined) {
        activeObservers.push(obs);
      }
    }
  }

  if (options.onBeforeSend !== undefined && typeof options.onBeforeSend !== "function") {
    throw new EmailConfigurationError("Mailer onBeforeSend must be a function.");
  }

  if (options.clock !== undefined) {
    assertClock(options.clock);
  }

  return Object.freeze({
    transport: options.transport,
    ownsTransport: options.ownsTransport,
    defaults: Object.freeze({
      ...(from === undefined ? {} : { from }),
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(headers === undefined ? {} : { headers }),
      ...(overrideTo === undefined ? {} : { overrideTo }),
    }),
    limits: Object.freeze({
      maxAttachments,
      maxTotalAttachmentBytes,
    }),
    retry,
    batchConcurrency,
    templateEntries: Object.freeze([...templateMap.entries()]),
    observers: Object.freeze(activeObservers),
    onBeforeSend: options.onBeforeSend,
    logger: options.logger,
    clock: options.clock ?? systemEmailClock,
  });
}
