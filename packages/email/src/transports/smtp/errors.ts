import { EmailTransportError } from "../../errors.ts";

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

export function classifySmtpError(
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
