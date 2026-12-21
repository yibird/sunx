import type { LogContext } from "@sunxjs/core";
import type { EmailClock, NormalizedEmailMessage } from "../contracts.ts";
import { EmailError, EmailTransportError } from "../errors.ts";
import type { NormalizedRetryConfig } from "./options.ts";

/** 检查 `onBeforeSend` 钩子是否修改了任意邮件头（用于跳过无变化的重复校验）。 */
export function headersUnchanged(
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

/** 统计规范化邮件的收件人总数（to + cc + bcc）。 */
export function countRecipients(message: NormalizedEmailMessage): number {
  return message.to.length + message.cc.length + message.bcc.length;
}

/** 合并批量发送分片中多个 `AbortSignal`，返回统一信号与清理函数。 */
export function createBatchAbortSignal(signals: readonly AbortSignal[]): {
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

/** 针对可重试 `EmailTransportError` 执行带可选抖动的指数退避重试，并响应 `AbortSignal`。 */
export async function executeWithRetry<T>(params: {
  readonly transportName: string;
  readonly retry: NormalizedRetryConfig;
  readonly clock: EmailClock;
  readonly log: (
    level: "debug" | "warn" | "error",
    message: string,
    context: LogContext,
    error?: unknown,
  ) => void;
  readonly operation: "send" | "sendBatch";
  readonly run: () => Promise<T>;
  readonly signal: AbortSignal | undefined;
}): Promise<T> {
  const { transportName, retry, clock, log, operation, run, signal } = params;
  const { maxAttempts, delayMs, maxDelayMs, jitter } = retry;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new EmailTransportError(transportName, `Email ${operation} was aborted.`, {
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
              transportName,
              `Email ${operation} failed on transport "${transportName}".`,
              { retryable: false, cause: error },
            );

      const canRetry =
        attempt < maxAttempts &&
        normalizedError instanceof EmailTransportError &&
        normalizedError.retryable &&
        !signal?.aborted;

      if (!canRetry) {
        log(
          "error",
          `Email ${operation} failed on transport "${transportName}".`,
          {
            event: operation === "sendBatch" ? "email.batchSendFailed" : "email.sendFailed",
            transport: transportName,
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

      log("warn", `Retrying email ${operation} on transport "${transportName}".`, {
        event: "email.retrying",
        transport: transportName,
        operation,
        attempt,
        maxAttempts,
        delayMs: waitMs,
      });

      try {
        await clock.sleep(waitMs, signal);
      } catch (abortCause) {
        throw new EmailTransportError(transportName, `Email ${operation} retry was aborted.`, {
          retryable: false,
          cause: signal?.reason ?? abortCause,
        });
      }
    }
  }

  // 理论上不会到达此处（循环至少执行一次并返回或抛出）。
  throw new EmailTransportError(transportName, `Email ${operation} exhausted retry attempts.`);
}
