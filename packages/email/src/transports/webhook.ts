import type { EmailSendResult, EmailTransport, NormalizedEmailMessage } from "../contracts.ts";
import { EmailConfigurationError, EmailTransportError } from "../errors.ts";
import { collectRecipientAddresses } from "../normalize/address.ts";
import { encodeBytesToBase64 } from "../normalize/attachments.ts";
import { mergeHeaders, normalizeHeaders } from "../normalize/headers.ts";

/** 与标准 `fetch` 兼容的最小函数签名，便于离线单测注入。 */
export type WebhookFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Webhook 请求体签名钩子，返回附加到本次请求上的签名头。 */
export type WebhookSignHook = (
  body: string,
) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;

/** `WebhookEmailTransport` 配置选项（零第三方依赖，基于原生 `fetch`）。 */
export interface WebhookEmailTransportOptions {
  /** 目标 Webhook 网关 URL（仅支持 `http:` / `https:`）。 */
  readonly url: string;
  /** HTTP 请求方法，默认 `"POST"`。 */
  readonly method?: "POST" | "PUT";
  /** 固定附加到每次请求的静态 HTTP 头（如鉴权 Token）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 单次 HTTP 请求超时毫秒数，默认 `10000`。 */
  readonly timeoutMs?: number;
  /** 可选自定义 `fetch` 实现，默认使用 `globalThis.fetch`。 */
  readonly fetch?: WebhookFetchLike;
  /** 可选请求体签名钩子（例如计算 HMAC-SHA256 签名头）。 */
  readonly sign?: WebhookSignHook;
  /** 自定义传输器名称，默认 `"webhook"`。 */
  readonly name?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Type": "application/json",
  Accept: "application/json",
});

function normalizeWebhookUrl(raw: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new EmailConfigurationError("WebhookEmailTransport requires a non-empty url.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new EmailConfigurationError(`WebhookEmailTransport url "${raw}" is invalid.`, { cause });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new EmailConfigurationError("WebhookEmailTransport url must use http or https protocol.");
  }
  return raw;
}

function serializeWebhookBody(message: NormalizedEmailMessage): string {
  const payload: Record<string, unknown> = {
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    replyTo: message.replyTo,
    subject: message.subject,
    ...(message.text === undefined ? {} : { text: message.text }),
    ...(message.html === undefined ? {} : { html: message.html }),
    attachments: message.attachments.map((attachment) => ({
      filename: attachment.filename,
      content: encodeBytesToBase64(attachment.content),
      contentType: attachment.contentType,
      ...(attachment.cid === undefined ? {} : { cid: attachment.cid }),
    })),
    headers: message.headers,
    tags: message.tags,
    ...(message.idempotencyKey === undefined ? {} : { idempotencyKey: message.idempotencyKey }),
    ...(message.transportOptions === undefined
      ? {}
      : { transportOptions: message.transportOptions }),
  };
  return JSON.stringify(payload);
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
      // 非 JSON 错误体直接返回截断文本。
    }
    return text.trim().slice(0, 300);
  } catch {
    return `HTTP ${response.status} ${response.statusText}`.trim();
  }
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function extractWebhookResultId(parsed: unknown, response: Response): string {
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as { id?: unknown; messageId?: unknown };
    if (typeof record.id === "string" && record.id.trim().length > 0) {
      return record.id.trim();
    }
    if (typeof record.messageId === "string" && record.messageId.trim().length > 0) {
      return record.messageId.trim();
    }
  }
  const headerId = response.headers.get("x-message-id")?.trim();
  if (headerId && headerId.length > 0) {
    return headerId;
  }
  return `whk_${crypto.randomUUID()}`;
}

/**
 * 通用 HTTP Webhook 邮件传输器（子路径 `@sunxjs/email/webhook`，零第三方依赖）。
 * 适用于自建邮件网关、Mailpit 或企业通知服务；支持自定义静态头、动态签名钩子、
 * Base64 附件序列化与 429/5xx/超时可重试错误分类。
 */
export class WebhookEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #url: string;
  readonly #method: "POST" | "PUT";
  readonly #baseHeaders: Readonly<Record<string, string>>;
  readonly #timeoutMs: number;
  readonly #fetch: WebhookFetchLike;
  readonly #sign: WebhookSignHook | undefined;

  constructor(options: WebhookEmailTransportOptions) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new EmailConfigurationError("WebhookEmailTransport options must be an object.");
    }

    this.#url = normalizeWebhookUrl(options.url);

    const method = options.method ?? "POST";
    if (method !== "POST" && method !== "PUT") {
      throw new EmailConfigurationError('WebhookEmailTransport method must be "POST" or "PUT".');
    }
    this.#method = method;

    try {
      const staticHeaders = normalizeHeaders(options.headers, "headers");
      // 构造期预先合并默认 JSON 头与自定义静态头，避免每次 send() 重复分配与合并。
      this.#baseHeaders = mergeHeaders(DEFAULT_WEBHOOK_HEADERS, staticHeaders);
    } catch (cause) {
      throw new EmailConfigurationError("WebhookEmailTransport headers are invalid.", { cause });
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new EmailConfigurationError(
        "WebhookEmailTransport timeoutMs must be a positive integer.",
      );
    }
    this.#timeoutMs = timeoutMs;

    if (options.fetch !== undefined) {
      if (typeof options.fetch !== "function") {
        throw new EmailConfigurationError("WebhookEmailTransport fetch must be a function.");
      }
      this.#fetch = options.fetch;
    } else {
      this.#fetch = globalThis.fetch.bind(globalThis);
    }

    if (options.sign !== undefined) {
      if (typeof options.sign !== "function") {
        throw new EmailConfigurationError("WebhookEmailTransport sign must be a function.");
      }
      this.#sign = options.sign;
    }

    if (options.name !== undefined) {
      if (typeof options.name !== "string" || options.name.trim().length === 0) {
        throw new EmailConfigurationError("WebhookEmailTransport name must be a non-empty string.");
      }
      this.name = options.name.trim();
    } else {
      this.name = "webhook";
    }
  }

  /** 将规范化邮件序列化为 JSON 并投递至目标 Webhook 端点。 */
  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    const signal = message.signal;
    if (signal?.aborted) {
      throw new EmailTransportError(this.name, "Webhook email request was aborted.", {
        retryable: false,
        cause: signal.reason,
      });
    }

    const body = serializeWebhookBody(message);

    let signedHeaders: Readonly<Record<string, string>> | undefined;
    if (this.#sign !== undefined) {
      try {
        const rawSigned = await this.#sign(body);
        signedHeaders = normalizeHeaders(rawSigned, "sign");
      } catch (cause) {
        throw new EmailTransportError(this.name, "Webhook request signing failed.", {
          retryable: false,
          cause,
        });
      }
    }

    let finalHeaders: Readonly<Record<string, string>> = this.#baseHeaders;
    if (message.idempotencyKey !== undefined) {
      finalHeaders = mergeHeaders(finalHeaders, { "Idempotency-Key": message.idempotencyKey });
    }
    if (signedHeaders !== undefined) {
      finalHeaders = mergeHeaders(finalHeaders, signedHeaders);
    }

    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let callerAbortReason: unknown;

    const onCallerAbort = () => {
      callerAborted = true;
      callerAbortReason = signal?.reason;
      controller.abort(signal?.reason);
    };
    if (signal) {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Webhook request timed out after ${this.#timeoutMs}ms.`));
    }, this.#timeoutMs);
    timer.unref?.();

    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: this.#method,
        headers: { ...finalHeaders },
        body,
        signal: controller.signal,
      });
    } catch (cause) {
      if (callerAborted) {
        throw new EmailTransportError(this.name, "Webhook email request was aborted.", {
          retryable: false,
          cause: callerAbortReason ?? cause,
        });
      }
      if (timedOut) {
        throw new EmailTransportError(
          this.name,
          `Webhook request timed out after ${this.#timeoutMs}ms.`,
          { retryable: true, cause },
        );
      }
      throw new EmailTransportError(this.name, "Webhook network request failed.", {
        retryable: true,
        cause,
      });
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onCallerAbort);
      }
    }

    if (!response.ok) {
      const detail = await readResponseErrorMessage(response);
      throw new EmailTransportError(
        this.name,
        `Webhook request failed (${response.status}): ${detail}`,
        {
          retryable: isRetryableHttpStatus(response.status),
          statusCode: response.status,
        },
      );
    }

    let parsedBody: unknown;
    try {
      const text = await response.text();
      if (text.trim().length > 0) {
        try {
          parsedBody = JSON.parse(text);
        } catch {
          parsedBody = text;
        }
      }
    } catch {
      parsedBody = undefined;
    }

    const id = extractWebhookResultId(parsedBody, response);
    return Object.freeze({
      id,
      transport: this.name,
      accepted: collectRecipientAddresses(message),
      ...(parsedBody === undefined ? {} : { response: parsedBody }),
    });
  }
}
