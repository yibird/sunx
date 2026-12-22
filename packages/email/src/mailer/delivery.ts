import type { LogContext, Logger } from "@sunxjs/core";
import type {
  EmailBeforeSendHook,
  EmailClock,
  EmailObservation,
  EmailObserver,
  EmailOperation,
  EmailOperationOutcome,
  EmailTransport,
  NormalizedEmailMessage,
} from "../contracts.ts";
import { normalizeHeaders } from "../normalize/headers.ts";
import type { NormalizedRetryConfig } from "./config.ts";
import { executeWithRetry, headersUnchanged } from "./retry.ts";

interface MailDeliveryHost {
  readonly transport: EmailTransport;
  readonly retry: NormalizedRetryConfig;
  readonly observers: EmailObserver[];
  readonly onBeforeSend: EmailBeforeSendHook | undefined;
  readonly logger: Logger;
  readonly clock: EmailClock;
}

export class MailDelivery {
  constructor(private readonly host: MailDeliveryHost) {}

  applyBeforeSend(normalized: NormalizedEmailMessage): NormalizedEmailMessage {
    const hook = this.host.onBeforeSend;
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
      this.log(
        "warn",
        `Email onBeforeSend hook failed on transport "${this.host.transport.name}".`,
        {
          event: "email.beforeSendFailed",
          transport: this.host.transport.name,
        },
      );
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

  executeWithRetry<T>(
    operation: "send" | "sendBatch",
    run: () => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    return executeWithRetry({
      transportName: this.host.transport.name,
      retry: this.host.retry,
      clock: this.host.clock,
      log: (level, message, context, error) => this.log(level, message, context, error),
      operation,
      run,
      signal,
    });
  }

  log(
    level: "debug" | "warn" | "error",
    message: string,
    context: LogContext,
    error?: unknown,
  ): void {
    try {
      if (level === "error") this.host.logger.error(message, error, context);
      else if (level === "warn") this.host.logger.warn(message, context);
      else this.host.logger.debug(message, context);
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
      transport: this.host.transport.name,
      outcome,
      durationMs: Math.max(0, this.host.clock.monotonicNow() - startedAt),
      ...(meta?.recipientCount === undefined ? {} : { recipientCount: meta.recipientCount }),
      ...(meta?.messageCount === undefined ? {} : { messageCount: meta.messageCount }),
      ...(error === undefined ? {} : { error }),
    });

    for (const observer of this.host.observers) {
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

  async observed<T>(
    operation: EmailOperation,
    run: () => Promise<T>,
    getMeta?: () => {
      readonly recipientCount?: number;
      readonly messageCount?: number;
    },
  ): Promise<T> {
    if (this.host.observers.length === 0) {
      return run();
    }
    const startedAt = this.host.clock.monotonicNow();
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
