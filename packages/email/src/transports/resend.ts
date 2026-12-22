import type { EmailSendResult, EmailTransport, NormalizedEmailMessage } from "../contracts.ts";
import { EmailConfigurationError, EmailTransportError } from "../errors.ts";
import { assertNoHeaderInjection } from "../normalize/validation.ts";
import { collectRecipientAddresses, formatAddress } from "../normalize/address.ts";
import { encodeBytesToBase64 } from "../normalize/attachments.ts";

/** 与标准 `fetch` 兼容的最小函数签名，便于在单测中注入离线桩。 */
export type ResendFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** `ResendEmailTransport` 配置选项（零第三方依赖，基于原生 `fetch`）。 */
export interface ResendEmailTransportOptions {
  /** Resend API Key（必填）。 */
  readonly apiKey: string;
  /** Resend API 基地址，默认 `"https://api.resend.com"`。 */
  readonly baseUrl?: string;
  /** 单次 HTTP 请求超时毫秒数，默认 `10000`。 */
  readonly timeoutMs?: number;
  /** 可选自定义 `fetch` 实现，默认使用 `globalThis.fetch`。 */
  readonly fetch?: ResendFetchLike;
  /** 自定义传输器名称，默认 `"resend"`。 */
  readonly name?: string;
}

const DEFAULT_RESEND_BASE_URL = "https://api.resend.com";
const DEFAULT_TIMEOUT_MS = 10_000;
/** Resend `/emails/batch` 接口单批最多 100 封邮件。 */
const RESEND_BATCH_CHUNK_SIZE = 100;

function normalizeBaseUrl(raw: string | undefined): string {
  const value = raw ?? DEFAULT_RESEND_BASE_URL;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new EmailConfigurationError(
      "ResendEmailTransport baseUrl must be a non-empty URL string.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (cause) {
    throw new EmailConfigurationError(`ResendEmailTransport baseUrl "${value}" is invalid.`, {
      cause,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new EmailConfigurationError(
      "ResendEmailTransport baseUrl must use http or https protocol.",
    );
  }
  return value.replace(/\/+$/, "");
}

function toResendPayload(message: NormalizedEmailMessage): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...message.transportOptions,
    from: formatAddress(message.from),
    to: message.to.map(formatAddress),
    subject: message.subject,
  };

  if (message.cc.length > 0) {
    payload.cc = message.cc.map(formatAddress);
  }
  if (message.bcc.length > 0) {
    payload.bcc = message.bcc.map(formatAddress);
  }
  if (message.replyTo.length > 0) {
    payload.reply_to =
      message.replyTo.length === 1
        ? formatAddress(message.replyTo[0]!)
        : message.replyTo.map(formatAddress);
  }
  if (message.text !== undefined) {
    payload.text = message.text;
  }
  if (message.html !== undefined) {
    payload.html = message.html;
  }
  if (Object.keys(message.headers).length > 0) {
    payload.headers = { ...message.headers };
  }
  if (message.tags.length > 0) {
    payload.tags = message.tags.map((tag) => ({ name: tag.name, value: tag.value }));
  }
  if (message.attachments.length > 0) {
    payload.attachments = message.attachments.map((attachment) => ({
      filename: attachment.filename,
      content: encodeBytesToBase64(attachment.content),
      content_type: attachment.contentType,
      ...(attachment.cid === undefined ? {} : { content_id: attachment.cid }),
    }));
  }

  return payload;
}

async function readResponseErrorMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (text.trim().length === 0) {
      return `HTTP ${response.status} ${response.statusText}`.trim();
    }
    try {
      const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
      if (typeof parsed.message === "string" && parsed.message.trim().length > 0) {
        return parsed.message.trim();
      }
      if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
        return parsed.error.trim();
      }
    } catch {
      // 非 JSON 错误体直接截取文本摘要。
    }
    return text.trim().slice(0, 300);
  } catch {
    return `HTTP ${response.status} ${response.statusText}`.trim();
  }
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Resend HTTP API 邮件传输器（子路径 `@sunxjs/email/resend`，零第三方依赖）。
 * 支持单封发送（`POST /emails`）、自动分片批量发送（`POST /emails/batch`，每片最多 100 封）、
 * Base64 附件、幂等键、标签以及 429/5xx/超时可重试错误分类。
 */
export class ResendEmailTransport implements EmailTransport {
  readonly name: string;
  readonly maxBatchSize = RESEND_BATCH_CHUNK_SIZE;
  readonly #authHeader: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: ResendFetchLike;

  constructor(options: ResendEmailTransportOptions) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new EmailConfigurationError("ResendEmailTransport options must be an object.");
    }

    if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
      throw new EmailConfigurationError("ResendEmailTransport requires a non-empty apiKey.");
    }
    try {
      assertNoHeaderInjection(options.apiKey, "apiKey");
    } catch (cause) {
      throw new EmailConfigurationError(
        "ResendEmailTransport apiKey contains invalid characters.",
        {
          cause,
        },
      );
    }
    this.#authHeader = `Bearer ${options.apiKey.trim()}`;

    this.#baseUrl = normalizeBaseUrl(options.baseUrl);

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new EmailConfigurationError(
        "ResendEmailTransport timeoutMs must be a positive integer.",
      );
    }
    this.#timeoutMs = timeoutMs;

    if (options.fetch !== undefined) {
      if (typeof options.fetch !== "function") {
        throw new EmailConfigurationError("ResendEmailTransport fetch must be a function.");
      }
      this.#fetch = options.fetch;
    } else {
      this.#fetch = globalThis.fetch.bind(globalThis);
    }

    if (options.name !== undefined) {
      if (typeof options.name !== "string" || options.name.trim().length === 0) {
        throw new EmailConfigurationError("ResendEmailTransport name must be a non-empty string.");
      }
      this.name = options.name.trim();
    } else {
      this.name = "resend";
    }
  }

  /** 通过 `POST /emails` 发送单封邮件。 */
  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    const signals = message.signal ? [message.signal] : [];
    const data = await this.#postJson(
      "/emails",
      toResendPayload(message),
      message.idempotencyKey,
      signals,
    );

    const id =
      typeof data === "object" &&
      data !== null &&
      typeof (data as { id?: unknown }).id === "string" &&
      (data as { id: string }).id.length > 0
        ? (data as { id: string }).id
        : undefined;

    if (id === undefined) {
      throw new EmailTransportError(
        this.name,
        "Resend API response did not include a valid email id.",
        { retryable: false },
      );
    }

    return Object.freeze({
      id,
      transport: this.name,
      accepted: collectRecipientAddresses(message),
      response: data,
    });
  }

  /**
   * 通过 `POST /emails/batch` 批量发送邮件，按 Resend 上限（100 封/批）自动分片。
   */
  async sendBatch(
    messages: readonly NormalizedEmailMessage[],
  ): Promise<readonly EmailSendResult[]> {
    if (messages.length === 0) {
      return Object.freeze([]);
    }

    const results: EmailSendResult[] = [];
    const totalChunks = Math.ceil(messages.length / RESEND_BATCH_CHUNK_SIZE);

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      const start = chunkIndex * RESEND_BATCH_CHUNK_SIZE;
      const chunk = messages.slice(start, start + RESEND_BATCH_CHUNK_SIZE);
      const uniqueSignals = new Set<AbortSignal>();
      for (const item of chunk) {
        if (item.signal) uniqueSignals.add(item.signal);
      }

      const firstKey = chunk[0]?.idempotencyKey;
      const chunkIdempotencyKey =
        firstKey !== undefined
          ? totalChunks > 1
            ? `${firstKey}:${chunkIndex}`
            : firstKey
          : crypto.randomUUID();

      let responseData: unknown;
      try {
        responseData = await this.#postJson(
          "/emails/batch",
          chunk.map(toResendPayload),
          chunkIdempotencyKey,
          [...uniqueSignals],
        );
      } catch (error) {
        if (error instanceof EmailTransportError) {
          throw new EmailTransportError(error.transport, error.message, {
            retryable: error.retryable,
            statusCode: error.statusCode,
            cause: error.cause ?? error,
            results,
          });
        }
        throw new EmailTransportError(this.name, "Resend batch API request failed.", {
          retryable: false,
          cause: error,
          results,
        });
      }

      const items = Array.isArray(responseData)
        ? responseData
        : typeof responseData === "object" &&
            responseData !== null &&
            Array.isArray((responseData as { data?: unknown }).data)
          ? (responseData as { data: unknown[] }).data
          : undefined;

      if (items === undefined || items.length !== chunk.length) {
        throw new EmailTransportError(
          this.name,
          "Resend batch API response length did not match request batch size.",
          { retryable: false, results },
        );
      }

      for (let i = 0; i < chunk.length; i++) {
        const message = chunk[i]!;
        const entry = items[i];
        const id =
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { id?: unknown }).id === "string" &&
          (entry as { id: string }).id.length > 0
            ? (entry as { id: string }).id
            : undefined;
        if (id === undefined) {
          throw new EmailTransportError(
            this.name,
            `Resend batch API item at index ${start + i} did not include a valid email id.`,
            { retryable: false, results },
          );
        }
        results.push(
          Object.freeze({
            id,
            transport: this.name,
            accepted: collectRecipientAddresses(message),
            response: entry,
          }),
        );
      }
    }

    return Object.freeze(results);
  }

  async #postJson(
    path: string,
    payload: unknown,
    idempotencyKey: string | undefined,
    signals: readonly AbortSignal[],
  ): Promise<unknown> {
    for (const signal of signals) {
      if (signal.aborted) {
        throw new EmailTransportError(this.name, "Resend email request was aborted.", {
          retryable: false,
          cause: signal.reason,
        });
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let callerAbortReason: unknown;

    const cleanups: Array<() => void> = [];
    for (const signal of signals) {
      const onAbort = () => {
        callerAborted = true;
        callerAbortReason = signal.reason;
        controller.abort(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Resend API request timed out after ${this.#timeoutMs}ms.`));
    }, this.#timeoutMs);
    timer.unref?.();

    const headers: Record<string, string> = {
      Authorization: this.#authHeader,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (cause) {
      if (callerAborted) {
        throw new EmailTransportError(this.name, "Resend email request was aborted.", {
          retryable: false,
          cause: callerAbortReason ?? cause,
        });
      }
      if (timedOut) {
        throw new EmailTransportError(
          this.name,
          `Resend API request timed out after ${this.#timeoutMs}ms.`,
          { retryable: true, cause },
        );
      }
      throw new EmailTransportError(this.name, "Resend API network request failed.", {
        retryable: true,
        cause,
      });
    } finally {
      clearTimeout(timer);
      for (const cleanup of cleanups) cleanup();
    }

    if (!response.ok) {
      const detail = await readResponseErrorMessage(response);
      throw new EmailTransportError(
        this.name,
        `Resend API request failed (${response.status}): ${detail}`,
        {
          retryable: isRetryableHttpStatus(response.status),
          statusCode: response.status,
        },
      );
    }

    try {
      return await response.json();
    } catch (cause) {
      throw new EmailTransportError(this.name, "Resend API returned invalid JSON response.", {
        retryable: false,
        statusCode: response.status,
        cause,
      });
    }
  }
}
