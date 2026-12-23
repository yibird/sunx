---
title: Custom Transports, Observability & Errors
---

# Custom Transports, Observability & Errors

Beyond the five built-in transports, every extension point in `@sunxjs/email` is modeled as a small, orthogonal TypeScript contract paired with a structured 7-class `EmailError` hierarchy:

| Extension Contract | Role | Typical Use Cases |
|---|---|---|
| `EmailTransport` | Underlying delivery backend | Integrate Postmark / SendGrid / AWS SES, build Failover wrappers, or enforce domain allowlists |
| `EmailBeforeSendHook` (`onBeforeSend`) | Pre-send header injection hook | Inject trace headers (`traceparent` / `X-Request-Id`), tenant IDs, or `List-Unsubscribe` headers |
| `EmailObserver` (`observer` / `observers[]`) | Zero-PII side-channel observer | Report Prometheus / OpenTelemetry metrics, failure alerts, and latency histograms |
| `EmailClock` (`clock`) | Clock & sleep abstraction | Deterministic sub-millisecond retry backoff and `AbortSignal` unit tests |
| `verifyEmailTransportContract` (`@sunxjs/email/testing`) | Official contract test suite | One-line verification that any custom `EmailTransport` obeys every contract rule |

---

## 1. `EmailTransport` Contract & `NormalizedEmailMessage` Guarantees

```ts
export interface EmailTransport {
  readonly name: string;
  readonly maxBatchSize?: number;
  send(message: NormalizedEmailMessage): Promise<EmailSendResult>;
  sendBatch?(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]>;
  verify?(): Promise<void>;
  close?(): Promise<void> | void;
}
```

### Invariants Guaranteed by `Mailer`

Every `NormalizedEmailMessage` passed to `transport.send(message)` is already validated, normalized, and frozen:

- `from` is guaranteed present and valid; `to` contains at least one valid address; `cc`, `bcc`, and `replyTo` are frozen arrays;
- `overrideTo` redirection has already run, with original recipients recorded in `X-Sunx-Original-*` headers;
- `subject` is trimmed, non-empty, and free of `\r`, `\n`, `\0`; at least one of `text` or `html` is non-empty;
- `attachments` satisfy `maxAttachments` and `maxTotalAttachmentBytes`, with isolated `Uint8Array` payloads and inferred `contentType`;
- `headers` already merge defaults, template headers, message headers, `overrideTo` headers, and `onBeforeSend` headers with full safety checks; `tags` are trimmed and validated.

### Four Rules Every Custom Transport Must Follow

1. **Classify `EmailTransportError.retryable` accurately**: set `retryable: true` for network failures, timeouts, HTTP `408`/`429`/`5xx`, and SMTP `4xx`; set `retryable: false` for permanent `4xx` errors and caller `AbortSignal` aborts.
2. **Return `transport: this.name`**: `EmailSendResult` must return a non-empty `id`, `transport === this.name`, and `accepted` recipient addresses.
3. **Declare optional capabilities cleanly**: omit `verify()` (or throw `EmailCapabilityError`) if unsupported; set `maxBatchSize` when implementing native chunked `sendBatch()` so `Mailer` chunks and retries per slice.
4. **Keep `close()` idempotent and reject post-close calls**: calling `close()` repeatedly must succeed, and post-close `send()` / `verify()` calls should throw `EmailClosedError`.

---

## 2. Example 1: Third-Party HTTP Transport (`PostmarkEmailTransport`)

A zero-dependency Postmark HTTP API transport implementing `send()`, native `maxBatchSize = 500` `sendBatch()`, `verify()`, request timeouts, and `AbortSignal` forwarding (the same pattern applies to SendGrid, Mailgun, or AWS SES HTTP APIs):

```ts
// postmark-transport.ts
import {
  EmailConfigurationError,
  EmailTransportError,
  type EmailSendResult,
  type EmailTransport,
  type NormalizedEmailAddress,
  type NormalizedEmailMessage,
} from "@sunxjs/email";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PostmarkEmailTransportOptions {
  readonly serverToken: string;
  readonly baseUrl?: string;
  readonly messageStream?: string;
  /** Per-request timeout in milliseconds; defaults to 10000. */
  readonly timeout?: number;
  readonly fetch?: FetchLike;
  readonly name?: string;
}

const POSTMARK_BATCH_LIMIT = 500;

function formatAddress(addr: NormalizedEmailAddress): string {
  if (!addr.name) return addr.address;
  const escaped = addr.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}" <${addr.address}>`;
}

function collectRecipients(msg: NormalizedEmailMessage): readonly string[] {
  return Object.freeze([
    ...msg.to.map((i) => i.address),
    ...msg.cc.map((i) => i.address),
    ...msg.bcc.map((i) => i.address),
  ]);
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class PostmarkEmailTransport implements EmailTransport {
  readonly name: string;
  readonly maxBatchSize = POSTMARK_BATCH_LIMIT;
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #messageStream: string;
  readonly #timeout: number;
  readonly #fetch: FetchLike;

  constructor(options: PostmarkEmailTransportOptions) {
    if (!options.serverToken || options.serverToken.trim().length === 0) {
      throw new EmailConfigurationError("PostmarkEmailTransport requires a non-empty serverToken.");
    }
    this.name = options.name?.trim() || "postmark";
    this.#token = options.serverToken.trim();
    this.#baseUrl = (options.baseUrl ?? "https://api.postmarkapp.com").replace(/\/+$/, "");
    this.#messageStream = options.messageStream ?? "outbound";
    this.#timeout = options.timeout ?? 10_000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    const signals = message.signal ? [message.signal] : [];
    const data = (await this.#request("POST", "/email", this.#toPayload(message), signals)) as {
      MessageID?: string;
      ErrorCode?: number;
      Message?: string;
    };

    if (!data?.MessageID || (data.ErrorCode !== undefined && data.ErrorCode !== 0)) {
      throw new EmailTransportError(
        this.name,
        `Postmark rejected email: ${data?.Message ?? "missing MessageID"}`,
        { retryable: false },
      );
    }

    return Object.freeze({
      id: data.MessageID,
      transport: this.name,
      accepted: collectRecipients(message),
      response: data,
    });
  }

  async sendBatch(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]> {
    if (messages.length === 0) return Object.freeze([]);
    const results: EmailSendResult[] = [];

    for (let offset = 0; offset < messages.length; offset += POSTMARK_BATCH_LIMIT) {
      const chunk = messages.slice(offset, offset + POSTMARK_BATCH_LIMIT);
      const signals = [...new Set(chunk.flatMap((m) => (m.signal ? [m.signal] : [])))];
      const items = (await this.#request(
        "POST",
        "/email/batch",
        chunk.map((m) => this.#toPayload(m)),
        signals,
      )) as Array<{ MessageID?: string; ErrorCode?: number; Message?: string }>;

      if (!Array.isArray(items) || items.length !== chunk.length) {
        throw new EmailTransportError(this.name, "Postmark batch response length mismatch.", {
          retryable: false,
          results,
        });
      }

      for (let i = 0; i < chunk.length; i++) {
        const entry = items[i]!;
        if (!entry.MessageID || (entry.ErrorCode !== undefined && entry.ErrorCode !== 0)) {
          throw new EmailTransportError(
            this.name,
            `Postmark batch item ${offset + i} failed: ${entry.Message ?? "missing MessageID"}`,
            { retryable: false, results },
          );
        }
        results.push(
          Object.freeze({
            id: entry.MessageID,
            transport: this.name,
            accepted: collectRecipients(chunk[i]!),
            response: entry,
          }),
        );
      }
    }

    return Object.freeze(results);
  }

  async verify(): Promise<void> {
    await this.#request("GET", "/server", undefined, []);
  }

  #toPayload(message: NormalizedEmailMessage): Record<string, unknown> {
    const headers = Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value }));
    if (message.idempotencyKey) {
      headers.push({ Name: "X-Idempotency-Key", Value: message.idempotencyKey });
    }
    return {
      From: formatAddress(message.from),
      To: message.to.map(formatAddress).join(", "),
      ...(message.cc.length > 0 ? { Cc: message.cc.map(formatAddress).join(", ") } : {}),
      ...(message.bcc.length > 0 ? { Bcc: message.bcc.map(formatAddress).join(", ") } : {}),
      ...(message.replyTo.length > 0
        ? { ReplyTo: message.replyTo.map(formatAddress).join(", ") }
        : {}),
      Subject: message.subject,
      ...(message.text !== undefined ? { TextBody: message.text } : {}),
      ...(message.html !== undefined ? { HtmlBody: message.html } : {}),
      ...(headers.length > 0 ? { Headers: headers } : {}),
      ...(message.tags.length > 0 ? { Tag: message.tags[0]!.value } : {}),
      ...(message.attachments.length > 0
        ? {
            Attachments: message.attachments.map((att) => ({
              Name: att.filename,
              Content: encodeBase64(att.content),
              ContentType: att.contentType,
              ...(att.cid !== undefined ? { ContentID: `cid:${att.cid}` } : {}),
            })),
          }
        : {}),
      MessageStream: this.#messageStream,
      ...(message.transportOptions ?? {}),
    };
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signals: readonly AbortSignal[],
  ): Promise<unknown> {
    for (const sig of signals) {
      if (sig.aborted) {
        throw new EmailTransportError(this.name, "Postmark request was aborted.", {
          retryable: false,
          cause: sig.reason,
        });
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let callerReason: unknown;
    const cleanups: Array<() => void> = [];

    for (const sig of signals) {
      const onAbort = () => {
        callerAborted = true;
        callerReason = sig.reason;
        controller.abort(sig.reason);
      };
      sig.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener("abort", onAbort));
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Postmark API timed out after ${this.#timeout}ms.`));
    }, this.#timeout);
    timer.unref?.();

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          "X-Postmark-Server-Token": this.#token,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (cause) {
      if (callerAborted) {
        throw new EmailTransportError(this.name, "Postmark request was aborted.", {
          retryable: false,
          cause: callerReason ?? cause,
        });
      }
      if (timedOut) {
        throw new EmailTransportError(
          this.name,
          `Postmark API timed out after ${this.#timeout}ms.`,
          { retryable: true, cause },
        );
      }
      throw new EmailTransportError(this.name, "Postmark network request failed.", {
        retryable: true,
        cause,
      });
    } finally {
      clearTimeout(timer);
      for (const cleanup of cleanups) cleanup();
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText);
      throw new EmailTransportError(
        this.name,
        `Postmark API failed (${response.status}): ${detail.slice(0, 300)}`,
        { retryable: isRetryableStatus(response.status), statusCode: response.status },
      );
    }

    return response.json();
  }
}
```

---

## 3. Example 2: Composable `FailoverEmailTransport` Wrapper

Compose any primary and fallback `EmailTransport` (e.g., Resend primary + SMTP fallback). Failover triggers only on retryable / `429` / `5xx` errors while preserving permanent `4xx` root causes:

```ts
// failover-transport.ts — run with: bun run failover-transport.ts
import {
  createMailer,
  EmailClosedError,
  EmailTransportError,
  MemoryEmailTransport,
  type EmailSendResult,
  type EmailTransport,
  type NormalizedEmailMessage,
} from "@sunxjs/email";

export interface FailoverEmailTransportOptions {
  readonly primary: EmailTransport;
  readonly fallback: EmailTransport;
  readonly name?: string;
  readonly shouldFailover?: (error: unknown) => boolean;
  readonly onFailover?: (info: {
    readonly from: string;
    readonly to: string;
    readonly error: unknown;
  }) => void;
}

function defaultShouldFailover(error: unknown): boolean {
  return (
    error instanceof EmailTransportError &&
    (error.retryable ||
      (error.statusCode !== undefined && (error.statusCode === 429 || error.statusCode >= 500)))
  );
}

export class FailoverEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #primary: EmailTransport;
  readonly #fallback: EmailTransport;
  readonly #shouldFailover: (error: unknown) => boolean;
  readonly #onFailover?: FailoverEmailTransportOptions["onFailover"];
  #closed = false;

  constructor(options: FailoverEmailTransportOptions) {
    this.name =
      options.name?.trim() || `failover(${options.primary.name}->${options.fallback.name})`;
    this.#primary = options.primary;
    this.#fallback = options.fallback;
    this.#shouldFailover = options.shouldFailover ?? defaultShouldFailover;
    this.#onFailover = options.onFailover;
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    this.#assertOpen();
    try {
      return this.#wrapResult(await this.#primary.send(message));
    } catch (error) {
      if (message.signal?.aborted || !this.#shouldFailover(error)) {
        throw error;
      }
      try {
        this.#onFailover?.({ from: this.#primary.name, to: this.#fallback.name, error });
      } catch {
        // Isolate alerting callback errors
      }
      return this.#wrapResult(await this.#fallback.send(message));
    }
  }

  async sendBatch(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]> {
    this.#assertOpen();
    if (messages.length === 0) return Object.freeze([]);
    const results: EmailSendResult[] = [];
    for (const message of messages) {
      results.push(await this.send(message));
    }
    return Object.freeze(results);
  }

  async verify(): Promise<void> {
    this.#assertOpen();
    try {
      if (typeof this.#primary.verify === "function") {
        await this.#primary.verify();
        return;
      }
    } catch (primaryError) {
      if (typeof this.#fallback.verify === "function") {
        await this.#fallback.verify();
        return;
      }
      throw primaryError;
    }
    if (typeof this.#fallback.verify === "function") {
      await this.#fallback.verify();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([this.#primary.close?.(), this.#fallback.close?.()]);
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
  }

  #wrapResult(result: EmailSendResult): EmailSendResult {
    return Object.freeze({
      ...result,
      transport: this.name,
      response: { delegatedTransport: result.transport, raw: result.response },
    });
  }
}

if (import.meta.main) {
  const brokenPrimary: EmailTransport = {
    name: "resend-primary",
    async send() {
      throw new EmailTransportError("resend-primary", "Upstream unavailable", {
        retryable: true,
        statusCode: 503,
      });
    },
  };
  const fallback = new MemoryEmailTransport({ name: "smtp-fallback" });

  await using mailer = createMailer({
    from: "no-reply@example.com",
    ownsTransport: true,
    transport: new FailoverEmailTransport({
      primary: brokenPrimary,
      fallback,
      onFailover: ({ from, to }) => console.warn(`[failover] ${from} -> ${to}`),
    }),
  });

  const result = await mailer.send({
    to: "ops@example.com",
    subject: "Alert Notification",
    text: "Delivered seamlessly via fallback when primary returned 503.",
  });
  console.log("Delivered:", result.id, "Fallback outbox size:", fallback.size);
}
```

---

## 4. Observability Extensions: `onBeforeSend`, `EmailObserver` & `EmailClock`

### 4.1 `onBeforeSend`: Combining Tracing & Domain Headers

```ts
import type { EmailBeforeSendHook } from "@sunxjs/email";
import { emailTraceHook } from "@sunxjs/logger";

export function createTenantEmailHook(getTenantId: () => string | undefined): EmailBeforeSendHook {
  const traceHook = emailTraceHook();
  return (ctx) => {
    traceHook(ctx); // injects W3C traceparent and X-Request-Id
    const tenantId = getTenantId();
    if (tenantId && !ctx.headers["X-Tenant-Id"]) {
      ctx.headers["X-Tenant-Id"] = tenantId;
    }
    if (!ctx.headers["List-Unsubscribe"]) {
      ctx.headers["List-Unsubscribe"] = "<https://example.com/unsubscribe>";
      ctx.headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
  };
}
```

### 4.2 `EmailObserver`: Zero-PII Telemetry (`observer` / `observers[]`)

After every `send`, `sendBatch`, `verify`, or `close` operation, `Mailer` dispatches a frozen `EmailObservation` (**never exposing email addresses, subjects, or bodies**). Synchronous throws and rejected promises from any observer are isolated independently:

| `EmailObservation` Field | Type | Description |
|---|---|---|
| `operation` | `"send" \| "sendBatch" \| "verify" \| "close"` | Operation name |
| `transport` | `string` | Underlying transport name |
| `outcome` | `"success" \| "error"` | Success or error outcome |
| `duration` | `number` | Total elapsed time in milliseconds (via `clock.monotonicNow()`) |
| `recipientCount` | `number \| undefined` | Total `to + cc + bcc` count (zero email addresses) |
| `messageCount` | `number \| undefined` | Number of messages involved |
| `error` | `unknown` | Error thrown when `outcome === "error"` |

In addition to automatic integration with [`@sunxjs/observability`](/en/ops/observability), writing a custom metrics observer takes just a few lines:

```ts
import { EmailError, type EmailObserver } from "@sunxjs/email";

export function createMetricsObserver() {
  const stats = {
    sentMessages: 0,
    sentRecipients: 0,
    errorsByType: new Map<string, number>(),
    durations: [] as number[],
  };

  const observer: EmailObserver = {
    onOperation(obs) {
      stats.durations.push(obs.duration);
      if (obs.outcome === "success") {
        stats.sentMessages += obs.messageCount ?? 0;
        stats.sentRecipients += obs.recipientCount ?? 0;
        return;
      }
      const key = obs.error instanceof EmailError ? obs.error.name : "UnknownError";
      stats.errorsByType.set(key, (stats.errorsByType.get(key) ?? 0) + 1);
    },
  };

  return { observer, stats };
}
```

### 4.3 `EmailClock`: Deterministic Retry Tests

Inject a fake `EmailClock` (`now()`, `monotonicNow()`, `sleep(ms, signal)`) via `MailerOptions.clock` to assert exact backoff delays and `AbortSignal` cancellation in under a millisecond (see [Contract Testing](/en/infra/email/testing)).

---

## 5. Complete 7-Class `EmailError` Hierarchy

Always branch with `error instanceof ...` and structured error properties rather than parsing error messages:

| Error Class | Inherits From | Extra Properties | Typical Cause | Recommended Handling |
|---|---|---|---|---|
| `EmailError` | `Error` | `cause?` | Base class for all `@sunxjs/email` errors | Catch-all guard for email subsystem failures |
| `EmailConfigurationError` | `EmailError` | `cause?` | Invalid options, invalid default addresses/retry params, or missing optional peer `nodemailer` | Fix startup config or install peer dep; never retry |
| `EmailValidationError` | `EmailError` | `cause?` | Invalid address, CRLF/NUL injection, missing `from`/`to`/`subject`/body, bad Base64, or attachment cap exceeded | Reject invalid input; wrap in `UnrecoverableJobError` inside queues |
| `EmailTransportError` | `EmailError` | `transport`, `retryable`, `statusCode?`, `results?`, `cause?` | HTTP/SMTP/custom transport failure, timeout, or abort; `results` preserves committed items on mid-batch failure | Retry only when `retryable === true`; inspect `results` to avoid duplicate batch resends |
| `EmailTemplateError` | `EmailError` | `template`, `cause?` | Unregistered template, renderer threw, non-object return, or missing string `subject` | Fix template code or payload; never retry blindly |
| `EmailClosedError` | `EmailError` | `cause?` | Calling `send`, `sendBatch`, `sendTemplate`, `registerTemplate`, or `verify` after `close()` | Fix shutdown order: stop producers/queues before closing `Mailer` |
| `EmailCapabilityError` | `EmailError` | `capability`, `transport`, `cause?` | Transport lacks requested capability (e.g., `verify()` on Resend or Webhook) | Catch and skip in startup probes when unsupported |

---

## Next Steps

- [Contract Testing](/en/infra/email/testing) — Run `@sunxjs/email/testing` to verify any custom `EmailTransport`.
- Back to [Quick Start & Module Setup](/en/infra/email/quick-start).
