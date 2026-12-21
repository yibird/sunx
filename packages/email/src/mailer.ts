import {
  createLogger,
  packageLogger,
  type Disposable,
  type LogContext,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type {
  EmailAddressInput,
  EmailBeforeSendHook,
  EmailClock,
  EmailMessage,
  EmailObservation,
  EmailObserver,
  EmailOperation,
  EmailOperationOutcome,
  EmailRetryOptions,
  EmailSendResult,
  EmailTemplateData,
  EmailTemplateMap,
  EmailTemplateMessage,
  EmailTemplateRenderer,
  EmailTransport,
  NormalizedEmailAddress,
  NormalizedEmailMessage,
} from "./contracts.ts";
import {
  EmailCapabilityError,
  EmailClosedError,
  EmailConfigurationError,
  EmailError,
  EmailTransportError,
  EmailValidationError,
} from "./errors.ts";
import {
  DEFAULT_MAX_ATTACHMENTS,
  DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
  mergeHeaders,
  normalizeAddress,
  normalizeAddressList,
  normalizeHeaders,
  normalizeMessage,
  type NormalizeMessageDefaults,
  type NormalizeMessageLimits,
} from "./normalize.ts";
import { EmailTemplateRegistry, validateTemplateEntry } from "./template.ts";
import { MemoryEmailTransport } from "./transports/memory.ts";

const DEFAULT_RETRY_MAX_ATTEMPTS = 1;
const DEFAULT_RETRY_DELAY_MS = 200;
const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;
const DEFAULT_BATCH_CONCURRENCY = 5;
const SET_DEFAULT_LOGGER = Symbol.for("sunx:email:setDefaultLogger");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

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

interface NormalizedRetryConfig {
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

interface InternalMailerConfig {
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
const systemEmailClock: EmailClock = Object.freeze({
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
  if (!Number.isInteger(resolved) || resolved <= 0) {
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
  if (!Number.isInteger(resolved) || resolved < 0) {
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

/** @internal 从已规范化的配置快照实例化 `Mailer`，确保 `packageLogger(..., "email")` 仅包装一次。 */
export function createMailerFromPrepared(
  prepared: PreparedMailerOptions,
  fallbackLogger?: Logger,
): Mailer {
  let transport: EmailTransport;
  let ownsTransport: boolean;
  if (prepared.transport === undefined) {
    transport = new MemoryEmailTransport();
    ownsTransport = prepared.ownsTransport ?? true;
  } else {
    transport = prepared.transport;
    ownsTransport = prepared.ownsTransport ?? false;
  }

  const rawLogger = prepared.logger ?? fallbackLogger;
  const logger =
    rawLogger !== undefined ? packageLogger(rawLogger, "email") : createLogger({ level: "silent" });
  const attachLogger = (
    transport as unknown as Record<symbol, ((value: Logger) => void) | undefined>
  )[SET_DEFAULT_LOGGER];
  if (typeof attachLogger === "function") {
    attachLogger.call(transport, logger);
  }

  return new Mailer({
    transport,
    ownsTransport,
    defaults: prepared.defaults,
    limits: prepared.limits,
    retry: prepared.retry,
    batchConcurrency: prepared.batchConcurrency,
    templates: new EmailTemplateRegistry(prepared.templateEntries),
    observers: prepared.observers,
    onBeforeSend: prepared.onBeforeSend,
    logger,
    clock: prepared.clock,
  });
}

function headersUnchanged(
  original: Readonly<Record<string, string>>,
  draft: Record<string, string>,
): boolean {
  const draftKeys = Object.keys(draft);
  const originalKeys = Object.keys(original);
  if (draftKeys.length !== originalKeys.length) {
    return false;
  }
  for (const key of draftKeys) {
    if (!Object.hasOwn(original, key) || original[key] !== draft[key]) {
      return false;
    }
  }
  return true;
}

function countRecipients(message: NormalizedEmailMessage): number {
  return message.to.length + message.cc.length + message.bcc.length;
}

function createBatchAbortSignal(signals: readonly AbortSignal[]): {
  readonly signal: AbortSignal | undefined;
  readonly cleanup: () => void;
} {
  if (signals.length === 0) {
    return { signal: undefined, cleanup: () => {} };
  }
  if (signals.length === 1) {
    return { signal: signals[0], cleanup: () => {} };
  }

  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const source of signals) {
    if (source.aborted) {
      controller.abort(source.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    const onAbort = () => controller.abort(source.reason);
    source.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => source.removeEventListener("abort", onAbort));
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn();
    },
  };
}

/**
 * 统一邮件发送门面：负责地址与头注入安全校验、附件限制、`overrideTo` 测试重定向、
 * 模板注册与渲染、指数退避重试、旁路可观测性以及 `@sunxjs/core` 生命周期管理。
 * 请通过 `createMailer()` 或 `EmailModule` 创建。
 */
export class Mailer<Templates extends EmailTemplateMap = EmailTemplateMap>
  implements OnApplicationShutdown, OnModuleDestroy, Disposable, AsyncDisposable
{
  declare readonly _templatesBrand?: Templates;
  readonly #transport: EmailTransport;
  readonly #ownsTransport: boolean;
  readonly #defaults: NormalizeMessageDefaults;
  readonly #limits: NormalizeMessageLimits;
  readonly #retry: NormalizedRetryConfig;
  readonly #batchConcurrency: number;
  readonly #templates: EmailTemplateRegistry;
  readonly #observers: EmailObserver[];
  #telemetrySources: Set<unknown> | undefined;
  readonly #onBeforeSend: EmailBeforeSendHook | undefined;
  readonly #logger: Logger;
  readonly #clock: EmailClock;
  readonly #inFlight = new Set<Promise<unknown>>();
  #closed = false;
  #closing: Promise<void> | undefined;

  /** @internal 请使用 `createMailer()` 或 `EmailModule`；构造参数不属于稳定公共契约。 */
  constructor(config: InternalMailerConfig) {
    this.#transport = config.transport;
    this.#ownsTransport = config.ownsTransport;
    this.#defaults = config.defaults;
    this.#limits = config.limits;
    this.#retry = config.retry;
    this.#batchConcurrency = config.batchConcurrency;
    this.#templates = config.templates;
    this.#observers = [...config.observers];
    this.#onBeforeSend = config.onBeforeSend;
    this.#logger = config.logger;
    this.#clock = config.clock;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `EmailObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: EmailObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onOperation !== "function"
    ) {
      throw new EmailConfigurationError("Email observer must implement onOperation().");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#observers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }

  /** 当前 `Mailer` 实例是否已关闭。 */
  get closed(): boolean {
    return this.#closed;
  }

  /** 底层传输器名称。 */
  get transportName(): string {
    return this.#transport.name;
  }

  /** 动态注册或覆盖命名邮件模板。 */
  registerTemplate<T>(name: string, renderer: EmailTemplateRenderer<T>): this {
    this.#assertOpen();
    this.#templates.register(name, renderer);
    return this;
  }

  /** 检查指定名称的邮件模板是否已注册。 */
  hasTemplate(name: string): boolean {
    return this.#templates.has(name);
  }

  /** 校验、规范化并发送单封邮件；可重试传输故障按配置自动指数退避重试。 */
  async send(message: EmailMessage): Promise<EmailSendResult> {
    let recipientCount: number | undefined;
    return this.#trackInFlight(
      this.#observed(
        "send",
        async () => {
          this.#assertOpen();
          const normalized = this.#applyBeforeSend(
            await normalizeMessage(message, this.#defaults, this.#limits),
          );
          recipientCount = countRecipients(normalized);
          const result = await this.#executeWithRetry(
            "send",
            () => this.#transport.send(normalized),
            normalized.signal,
          );
          this.#log("debug", `Email "${result.id}" sent via "${this.#transport.name}".`, {
            event: "email.sent",
            transport: this.#transport.name,
            id: result.id,
            recipientCount,
          });
          return result;
        },
        () => ({
          recipientCount,
          messageCount: 1,
        }),
      ),
    );
  }

  /**
   * 批量校验并发送多封邮件：
   * - 发送前先完成全部消息校验（任一非法即快速失败，不产生部分发送）；
   * - 传输器实现原生 `sendBatch` 时按分片委托并逐片重试（附带稳定分片幂等键，避免重发已成功分片）；
   * - 未实现原生 `sendBatch` 时按有界并发（默认 `5`）逐封发送与重试；
   * - 失败时在抛出的 `EmailTransportError.results` 上保留已完成的部分结果。
   */
  async sendBatch(messages: readonly EmailMessage[]): Promise<readonly EmailSendResult[]> {
    let recipientCount: number | undefined;
    let messageCount: number | undefined;
    return this.#trackInFlight(
      this.#observed(
        "sendBatch",
        async () => {
          this.#assertOpen();
          if (!Array.isArray(messages)) {
            throw new EmailValidationError("Email batch messages must be an array.");
          }
          messageCount = messages.length;
          if (messages.length === 0) {
            recipientCount = 0;
            return Object.freeze([]);
          }

          const normalizedList: NormalizedEmailMessage[] = [];
          let totalRecipients = 0;
          for (const msg of messages) {
            const normalized = this.#applyBeforeSend(
              await normalizeMessage(msg, this.#defaults, this.#limits),
            );
            totalRecipients += countRecipients(normalized);
            normalizedList.push(normalized);
          }
          recipientCount = totalRecipients;

          let results: readonly EmailSendResult[];
          if (typeof this.#transport.sendBatch === "function") {
            const chunkSize =
              this.#transport.maxBatchSize !== undefined &&
              Number.isInteger(this.#transport.maxBatchSize) &&
              this.#transport.maxBatchSize > 0
                ? this.#transport.maxBatchSize
                : normalizedList.length;
            const totalChunks = Math.ceil(normalizedList.length / chunkSize);
            const sent: EmailSendResult[] = [];
            for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
              const start = chunkIndex * chunkSize;
              const chunk = normalizedList.slice(start, start + chunkSize);
              const firstKey = chunk[0]?.idempotencyKey;
              if (this.#retry.maxAttempts > 1 && firstKey === undefined && chunk.length > 0) {
                const stableKey = crypto.randomUUID();
                chunk[0] = Object.freeze({ ...chunk[0]!, idempotencyKey: stableKey });
              }
              const uniqueSignals = new Set<AbortSignal>();
              for (const item of chunk) {
                if (item.signal) uniqueSignals.add(item.signal);
              }
              const combined = createBatchAbortSignal([...uniqueSignals]);
              try {
                const chunkResults = await this.#executeWithRetry(
                  "sendBatch",
                  () => this.#transport.sendBatch!(chunk),
                  combined.signal,
                );
                sent.push(...chunkResults);
              } catch (error) {
                const partialFromError =
                  error instanceof EmailTransportError && error.results !== undefined
                    ? error.results
                    : [];
                const combinedPartial = Object.freeze([...sent, ...partialFromError]);
                if (error instanceof EmailTransportError) {
                  throw new EmailTransportError(error.transport, error.message, {
                    retryable: error.retryable,
                    statusCode: error.statusCode,
                    cause: error.cause ?? error,
                    results: combinedPartial,
                  });
                }
                throw error;
              } finally {
                combined.cleanup();
              }
            }
            results = Object.freeze(sent);
          } else {
            const orderedResults = new Array<EmailSendResult | undefined>(normalizedList.length);
            const workerCount = Math.min(this.#batchConcurrency, normalizedList.length);
            let nextIndex = 0;
            let firstError: unknown;
            let hasError = false;
            const workers = Array.from({ length: workerCount }, async () => {
              while (!hasError) {
                const index = nextIndex++;
                if (index >= normalizedList.length) return;
                const item = normalizedList[index]!;
                try {
                  orderedResults[index] = await this.#executeWithRetry(
                    "send",
                    () => this.#transport.send(item),
                    item.signal,
                  );
                } catch (error) {
                  if (!hasError) {
                    hasError = true;
                    firstError = error;
                  }
                  return;
                }
              }
            });
            await Promise.all(workers);
            const completed = orderedResults.filter(
              (entry): entry is EmailSendResult => entry !== undefined,
            );
            if (hasError) {
              if (firstError instanceof EmailTransportError) {
                throw new EmailTransportError(firstError.transport, firstError.message, {
                  retryable: firstError.retryable,
                  statusCode: firstError.statusCode,
                  cause: firstError.cause ?? firstError,
                  results: completed,
                });
              }
              throw new EmailTransportError(
                this.#transport.name,
                `Email sendBatch failed on transport "${this.#transport.name}".`,
                { retryable: false, cause: firstError, results: completed },
              );
            }
            results = Object.freeze(completed);
          }

          this.#log(
            "debug",
            `Email batch (${results.length}) sent via "${this.#transport.name}".`,
            {
              event: "email.batchSent",
              transport: this.#transport.name,
              messageCount: results.length,
              recipientCount,
            },
          );

          return Object.freeze([...results]);
        },
        () => ({
          recipientCount,
          messageCount,
        }),
      ),
    );
  }

  /** 渲染命名模板并与消息参数合并后发送单封邮件；消息显式字段优先覆盖模板输出。 */
  sendTemplate<K extends keyof Templates & string>(
    name: K,
    data: EmailTemplateData<Templates[K]>,
    message: EmailTemplateMessage,
  ): Promise<EmailSendResult>;
  sendTemplate<T = unknown>(
    name: string extends keyof Templates ? string : never,
    data: T,
    message: EmailTemplateMessage,
  ): Promise<EmailSendResult>;
  async sendTemplate(
    name: string,
    data: unknown,
    message: EmailTemplateMessage,
  ): Promise<EmailSendResult> {
    let recipientCount: number | undefined;
    return this.#trackInFlight(
      this.#observed(
        "send",
        async () => {
          this.#assertOpen();
          if (typeof message !== "object" || message === null || Array.isArray(message)) {
            throw new EmailValidationError("Email message must be an object.");
          }

          const rendered = await this.#templates.render(name, data);
          // 避免重复规范化 message.headers：仅在模板提供 headers 时合并到有效默认头，交由 normalizeMessage 单次校验。
          let effectiveDefaults = this.#defaults;
          if (rendered.headers !== undefined) {
            const templateHeaders = normalizeHeaders(
              rendered.headers,
              `template("${name}").headers`,
            );
            if (Object.keys(templateHeaders).length > 0) {
              effectiveDefaults = {
                ...this.#defaults,
                headers: mergeHeaders(this.#defaults.headers, templateHeaders),
              };
            }
          }

          const text = message.text ?? rendered.text;
          const html = message.html ?? rendered.html;
          const mergedMessage = {
            ...message,
            subject: message.subject ?? rendered.subject,
            ...(text === undefined ? {} : { text }),
            ...(html === undefined ? {} : { html }),
          } as EmailMessage;

          const normalized = this.#applyBeforeSend(
            await normalizeMessage(mergedMessage, effectiveDefaults, this.#limits),
          );
          recipientCount = countRecipients(normalized);
          const result = await this.#executeWithRetry(
            "send",
            () => this.#transport.send(normalized),
            normalized.signal,
          );
          this.#log(
            "debug",
            `Template email "${name}" (${result.id}) sent via "${this.#transport.name}".`,
            {
              event: "email.sent",
              transport: this.#transport.name,
              id: result.id,
              template: name,
              recipientCount,
            },
          );
          return result;
        },
        () => ({
          recipientCount,
          messageCount: 1,
        }),
      ),
    );
  }

  /** 校验底层传输器连通性；若传输器未实现 `verify()` 则抛出 `EmailCapabilityError`。 */
  async verify(): Promise<void> {
    return this.#observed("verify", async () => {
      this.#assertOpen();
      if (typeof this.#transport.verify !== "function") {
        throw new EmailCapabilityError("verify", this.#transport.name);
      }
      try {
        await this.#transport.verify();
      } catch (error) {
        if (error instanceof EmailError) {
          throw error;
        }
        const wrapped = new EmailTransportError(
          this.#transport.name,
          `Email transport "${this.#transport.name}" verification failed.`,
          { retryable: false, cause: error },
        );
        this.#log(
          "error",
          `Email verify failed on transport "${this.#transport.name}".`,
          {
            event: "email.verifyFailed",
            transport: this.#transport.name,
          },
          error,
        );
        throw wrapped;
      }
    });
  }

  /**
   * 幂等关闭 `Mailer`；仅当 `Mailer` 拥有底层传输器（默认自动创建或显式 `ownsTransport: true`）时调用其 `close()`。
   */
  async close(): Promise<void> {
    if (this.#closing !== undefined) {
      return this.#closing;
    }
    if (this.#closed) {
      return;
    }
    this.#closed = true;

    const closing = this.#observed("close", async () => {
      if (this.#inFlight.size > 0) {
        await Promise.allSettled([...this.#inFlight]);
      }
      if (!this.#ownsTransport || typeof this.#transport.close !== "function") {
        return;
      }
      try {
        await this.#transport.close();
      } catch (error) {
        if (error instanceof EmailError) {
          throw error;
        }
        const wrapped = new EmailTransportError(
          this.#transport.name,
          `Failed to close email transport "${this.#transport.name}".`,
          { retryable: false, cause: error },
        );
        this.#log(
          "error",
          `Email close failed on transport "${this.#transport.name}".`,
          {
            event: "email.closeFailed",
            transport: this.#transport.name,
          },
          error,
        );
        throw wrapped;
      }
    }).finally(() => {
      this.#closing = undefined;
    });

    this.#closing = closing;
    return closing;
  }

  /** `@sunxjs/core` 应用停止钩子：幂等关闭受管传输器。 */
  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }

  /** `@sunxjs/core` 模块销毁与启动回滚钩子：幂等关闭受管传输器。 */
  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  /** `@sunxjs/core` `Disposable` 释放契约。 */
  async dispose(): Promise<void> {
    await this.close();
  }

  /** 标准异步释放协议（支持 `await using mailer = createMailer(...)`），等价于 `close()`。 */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.#inFlight.add(promise);
    const cleanup = () => {
      this.#inFlight.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new EmailClosedError();
    }
  }

  #applyBeforeSend(normalized: NormalizedEmailMessage): NormalizedEmailMessage {
    const hook = this.#onBeforeSend;
    if (hook === undefined) {
      return normalized;
    }

    const draftHeaders: Record<string, string> = { ...normalized.headers };
    try {
      const maybePromise = hook(
        Object.freeze({
          headers: draftHeaders,
          to: normalized.to,
          subject: normalized.subject,
        }),
      ) as unknown;
      if (
        maybePromise !== undefined &&
        typeof (maybePromise as PromiseLike<unknown>).then === "function"
      ) {
        void Promise.resolve(maybePromise).catch(() => {
          // 隔离误传异步钩子的未处理拒绝。
        });
      }
    } catch {
      // onBeforeSend 属于旁路注入钩子，异常隔离并回退原始邮件头继续发送。
      this.#log("warn", `Email onBeforeSend hook failed on transport "${this.#transport.name}".`, {
        event: "email.beforeSendFailed",
        transport: this.#transport.name,
      });
      return normalized;
    }

    if (headersUnchanged(normalized.headers, draftHeaders)) {
      return normalized;
    }

    // 钩子写入或修改的头仍须通过头名与 CRLF/NUL 注入校验。
    const validatedHeaders = normalizeHeaders(draftHeaders, "onBeforeSend.headers");
    return Object.freeze({
      ...normalized,
      headers: validatedHeaders,
    });
  }

  async #executeWithRetry<T>(
    operation: "send" | "sendBatch",
    run: () => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const { maxAttempts, delayMs, maxDelayMs, jitter } = this.#retry;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) {
        throw new EmailTransportError(this.#transport.name, `Email ${operation} was aborted.`, {
          retryable: false,
          cause: signal.reason,
        });
      }

      try {
        return await run();
      } catch (error) {
        const normalizedError =
          error instanceof EmailError
            ? error
            : new EmailTransportError(
                this.#transport.name,
                `Email ${operation} failed on transport "${this.#transport.name}".`,
                { retryable: false, cause: error },
              );

        const canRetry =
          attempt < maxAttempts &&
          normalizedError instanceof EmailTransportError &&
          normalizedError.retryable &&
          !signal?.aborted;

        if (!canRetry) {
          this.#log(
            "error",
            `Email ${operation} failed on transport "${this.#transport.name}".`,
            {
              event: operation === "sendBatch" ? "email.batchSendFailed" : "email.sendFailed",
              transport: this.#transport.name,
              attempt,
              maxAttempts,
            },
            normalizedError,
          );
          throw normalizedError;
        }

        const exponential = Math.min(maxDelayMs, delayMs * 2 ** (attempt - 1));
        const waitMs =
          exponential === 0
            ? 0
            : jitter
              ? Math.round(exponential * (0.5 + Math.random() * 0.5))
              : exponential;

        this.#log("warn", `Retrying email ${operation} on transport "${this.#transport.name}".`, {
          event: "email.retrying",
          transport: this.#transport.name,
          operation,
          attempt,
          maxAttempts,
          delayMs: waitMs,
        });

        try {
          await this.#clock.sleep(waitMs, signal);
        } catch (abortCause) {
          throw new EmailTransportError(
            this.#transport.name,
            `Email ${operation} retry was aborted.`,
            {
              retryable: false,
              cause: signal?.reason ?? abortCause,
            },
          );
        }
      }
    }

    // 理论上不会到达此处（循环至少执行一次并返回或抛出）。
    throw new EmailTransportError(
      this.#transport.name,
      `Email ${operation} exhausted retry attempts.`,
    );
  }

  #log(
    level: "debug" | "warn" | "error",
    message: string,
    context: LogContext,
    error?: unknown,
  ): void {
    try {
      if (level === "error") this.#logger.error(message, error, context);
      else if (level === "warn") this.#logger.warn(message, context);
      else this.#logger.debug(message, context);
    } catch {
      // 日志属于旁路能力，异常绝不能影响主流程。
    }
  }

  #report(
    operation: EmailOperation,
    outcome: EmailOperationOutcome,
    startedAt: number,
    meta?: { readonly recipientCount?: number; readonly messageCount?: number },
    error?: unknown,
  ): void {
    const observation: EmailObservation = Object.freeze({
      operation,
      transport: this.#transport.name,
      outcome,
      durationMs: Math.max(0, this.#clock.monotonicNow() - startedAt),
      ...(meta?.recipientCount === undefined ? {} : { recipientCount: meta.recipientCount }),
      ...(meta?.messageCount === undefined ? {} : { messageCount: meta.messageCount }),
      ...(error === undefined ? {} : { error }),
    });

    for (const observer of this.#observers) {
      try {
        const maybePromise = observer.onOperation!(observation);
        if (
          maybePromise !== undefined &&
          typeof (maybePromise as PromiseLike<void>).then === "function"
        ) {
          void Promise.resolve(maybePromise).catch(() => {
            // 隔离异步观测回调拒绝，避免产生 unhandledRejection。
          });
        }
      } catch {
        // 隔离同步观测回调异常，确保后续观测器与主流程不受影响。
      }
    }
  }

  async #observed<T>(
    operation: EmailOperation,
    run: () => Promise<T>,
    getMeta?: () => {
      readonly recipientCount?: number;
      readonly messageCount?: number;
    },
  ): Promise<T> {
    if (this.#observers.length === 0) {
      return run();
    }
    const startedAt = this.#clock.monotonicNow();
    try {
      const value = await run();
      this.#report(operation, "success", startedAt, getMeta?.());
      return value;
    } catch (error) {
      this.#report(operation, "error", startedAt, getMeta?.(), error);
      throw error;
    }
  }
}

Object.defineProperty(Mailer.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "email",
  enumerable: false,
});

/** 创建独立的 `Mailer` 实例；未指定 `transport` 时自动创建并拥有一个 `MemoryEmailTransport`。 */
export function createMailer<const Templates extends EmailTemplateMap = EmailTemplateMap>(
  options: MailerOptions<Templates> = {},
): Mailer<Templates> {
  return createMailerFromPrepared(prepareMailerOptions(options)) as unknown as Mailer<Templates>;
}
