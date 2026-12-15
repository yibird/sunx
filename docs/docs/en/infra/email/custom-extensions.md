---
title: Custom Transports, Hooks & Contracts
---

# Custom Transports, Hooks & Contracts

Beyond the five built-in transports, every extension point in `@sunxjs/email` is modeled as a small, orthogonal TypeScript contract:

| Extension Contract | Role | Typical Use Cases |
|---|---|---|
| `EmailTransport` | Underlying delivery backend | Integrate Postmark / SendGrid / AWS SES, build multi-channel Failover wrappers, or route traffic by tenant |
| `EmailBeforeSendHook` (`onBeforeSend`) | Pre-send header injection hook | Inject trace headers (`traceparent`/`X-Request-Id`), tenant IDs, or `List-Unsubscribe` headers |
| `EmailObserver` (`observer` / `observers[]`) | Zero-PII side-channel observer | Report Prometheus / OpenTelemetry metrics, failure alerts, and latency histograms |
| `EmailClock` (`clock`) | Clock & sleep abstraction | Deterministic sub-millisecond retry backoff and `AbortSignal` unit tests |
| `verifyEmailTransportContract` (`@sunxjs/email/testing`) | Official contract test suite | One-line verification that any custom `EmailTransport` obeys every guarantee |

---

## 1. `EmailTransport` Contract & `NormalizedEmailMessage` Guarantees

Any custom transport only needs to implement `EmailTransport`:

```ts
export interface EmailTransport {
  readonly name: string;
  send(message: NormalizedEmailMessage): Promise<EmailSendResult>;
  sendBatch?(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]>;
  verify?(): Promise<void>;
  close?(): Promise<void> | void;
}
```

### What `Mailer` Already Guarantees Before Calling Your Transport

Writing mail adapters is usually painful because of endless edge-case checks. In `@sunxjs/email`, the `NormalizedEmailMessage` passed into `transport.send(message)` is **already validated, normalized, and frozen**, so your transport can rely on these invariants:

- `message.from` is guaranteed present and valid (`NormalizedEmailAddress`);
- `message.to` has at least one valid recipient; `cc`, `bcc`, and `replyTo` are frozen arrays;
- `overrideTo` redirection has already been applied (with original recipients preserved in `X-Sunx-Original-*` headers);
- `message.subject` is trimmed, non-empty, and free of `\r`, `\n`, and `\0`;
- At least one of `message.text` or `message.html` is non-empty;
- `message.attachments` already satisfy `maxAttachments` and `maxTotalAttachmentBytes`; every attachment body is an isolated `Uint8Array`, `contentType` is already populated, and `filename` / `cid` are free of control characters;
- `message.headers` already merges defaults < template < message < `overrideTo` audit headers < `onBeforeSend`, with RFC 5322 name checks and CRLF/NUL validation complete;
- `message.tags` are trimmed and sanitized.

### Four Rules Every Custom Transport Must Follow

1. **Classify `EmailTransportError.retryable` accurately**: throw `new EmailTransportError(this.name, msg, { retryable: true, statusCode, cause })` for network failures, timeouts, HTTP `408`/`429`/`5xx`, or SMTP `4xx` transient errors so `Mailer`'s retry loop handles them. Always set `retryable: false` for permanent `4xx` auth/payload errors and caller `AbortSignal` cancellations.
2. **Return `transport: this.name`**: `EmailSendResult` must carry a non-empty `id`, `transport === this.name`, and the list of `accepted` recipient email addresses.
3. **Signal optional capabilities cleanly**: omit `verify()` (or throw `new EmailCapabilityError("verify", this.name)`) if unsupported; omit `sendBatch()` if the provider has no native batch endpoint (`Mailer` falls back sequentially).
4. **Make `close()` idempotent and reject post-close calls**: calling `close()` twice must never throw, and calling `send()` / `verify()` after `close()` should throw `EmailClosedError`. Pass `ownsTransport: true` to `createMailer()` / `EmailModule` if you want `Mailer` to manage closing your transport on shutdown.

---

## 2. Example 1: Implementing a Third-Party HTTP API Transport (`PostmarkEmailTransport`)

Here is a complete, zero-dependency **Postmark HTTP API** transport implementing `send()`, native chunked `sendBatch()`, `verify()`, `AbortSignal` forwarding + timeouts, zero-copy Base64 attachments, and accurate `retryable` status mapping (the exact same blueprint applies to SendGrid, Mailgun, or AWS SES HTTP APIs):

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

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface PostmarkEmailTransportOptions {
  /** Postmark Server API Token (required). */
  readonly serverToken: string;
  /** API base URL; defaults to `"https://api.postmarkapp.com"`. */
  readonly baseUrl?: string;
  /** Postmark Message Stream; defaults to `"outbound"`. */
  readonly messageStream?: string;
  /** Per-request timeout in ms; defaults to `10000`. */
  readonly timeoutMs?: number;
  /** Optional custom `fetch` implementation for offline unit tests. */
  readonly fetch?: FetchLike;
  /** Custom transport name; defaults to `"postmark"`. */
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
    ...msg.to.map((item) => item.address),
    ...msg.cc.map((item) => item.address),
    ...msg.bcc.map((item) => item.address),
  ]);
}

function encodeBase64(bytes: Uint8Array): string {
  // Zero-copy slice encoding avoids duplicating large attachment buffers
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class PostmarkEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #messageStream: string;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;

  constructor(options: PostmarkEmailTransportOptions) {
    if (!options.serverToken || options.serverToken.trim().length === 0) {
      throw new EmailConfigurationError("PostmarkEmailTransport requires a non-empty serverToken.");
    }
    this.name = options.name?.trim() || "postmark";
    this.#token = options.serverToken.trim();
    this.#baseUrl = (options.baseUrl ?? "https://api.postmarkapp.com").replace(/\/+$/, "");
    this.#messageStream = options.messageStream ?? "outbound";
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    const signals = message.signal ? [message.signal] : [];
    const data = (await this.#request(
      "POST",
      "/email",
      this.#toPostmarkPayload(message),
      signals,
    )) as { MessageID?: string; ErrorCode?: number; Message?: string };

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
    if (messages.length === 0) {
      return Object.freeze([]);
    }

    const results: EmailSendResult[] = [];
    for (let offset = 0; offset < messages.length; offset += POSTMARK_BATCH_LIMIT) {
      const chunk = messages.slice(offset, offset + POSTMARK_BATCH_LIMIT);
      const signals = [...new Set(chunk.flatMap((m) => (m.signal ? [m.signal] : [])))];

      const items = (await this.#request(
        "POST",
        "/email/batch",
        chunk.map((m) => this.#toPostmarkPayload(m)),
        signals,
      )) as Array<{ MessageID?: string; ErrorCode?: number; Message?: string }>;

      if (!Array.isArray(items) || items.length !== chunk.length) {
        throw new EmailTransportError(
          this.name,
          "Postmark batch response length did not match request batch size.",
          { retryable: false },
        );
      }

      for (let i = 0; i < chunk.length; i++) {
        const entry = items[i]!;
        if (!entry.MessageID || (entry.ErrorCode !== undefined && entry.ErrorCode !== 0)) {
          throw new EmailTransportError(
            this.name,
            `Postmark batch item ${offset + i} failed: ${entry.Message ?? "missing MessageID"}`,
            { retryable: false },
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

  /** Verifies server token validity and connectivity via `GET /server`. */
  async verify(): Promise<void> {
    await this.#request("GET", "/server", undefined, []);
  }

  #toPostmarkPayload(message: NormalizedEmailMessage): Record<string, unknown> {
    const headers = Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value }));
    if (message.idempotencyKey) {
      headers.push({ Name: "X-Idempotency-Key", Value: message.idempotencyKey });
    }

    return {
      From: formatAddress(message.from),
      To: message.to.map(formatAddress).join(", "),
      ...(message.cc.length > 0 ? { Cc: message.cc.map(formatAddress).join(", ") } : {}),
      ...(message.bcc.length > 0 ? { Bcc: message.bcc.map(formatAddress).join(", ") } : {}),
      ...(message.replyTo.length > 0 ? { ReplyTo: message.replyTo.map(formatAddress).join(", ") } : {}),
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
      controller.abort(new Error(`Postmark API timed out after ${this.#timeoutMs}ms.`));
    }, this.#timeoutMs);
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
          `Postmark API timed out after ${this.#timeoutMs}ms.`,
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
        {
          retryable: isRetryableStatus(response.status),
          statusCode: response.status,
        },
      );
    }

    return response.json();
  }
}
```

Plug it into `EmailModule` or `createMailer` just like any built-in transport:

```ts
import { EmailModule } from "@sunxjs/email";
import { PostmarkEmailTransport } from "./postmark-transport.ts";

export const emailModule = EmailModule.forRoot({
  from: { name: "Sunx", address: "no-reply@example.com" },
  transport: new PostmarkEmailTransport({
    serverToken: process.env.POSTMARK_SERVER_TOKEN!,
    timeoutMs: 8_000,
  }),
  retry: { maxAttempts: 3, delayMs: 250, maxDelayMs: 2_000 },
});
```

---

## 3. Example 2: Composable Extension — Multi-Channel `FailoverEmailTransport`

Because every backend implements the same `EmailTransport` interface, you can compose transports cleanly. Below is a production-ready `FailoverEmailTransport` that wraps a primary provider (e.g., `ResendEmailTransport`) and a fallback provider (e.g., `SmtpEmailTransport` or `WebhookEmailTransport`):

- Attempts delivery on `primary` first;
- Automatically fails over to `fallback` **only** when `primary` throws a failover-eligible error (`retryable === true`, `429`, or `5xx`) and `message.signal` has not been aborted;
- Never masks permanent `4xx` configuration or payload errors;
- Keeps `EmailSendResult.transport === this.name` and implements idempotent `close()`.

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
  /** Custom predicate controlling failover; defaults to retryable / 429 / 5xx errors. */
  readonly shouldFailover?: (error: unknown) => boolean;
  /** Optional zero-PII alerting hook triggered on failover. */
  readonly onFailover?: (info: {
    readonly from: string;
    readonly to: string;
    readonly error: unknown;
  }) => void;
}

function defaultShouldFailover(error: unknown): boolean {
  if (error instanceof EmailTransportError) {
    if (error.retryable) return true;
    if (error.statusCode !== undefined && (error.statusCode === 429 || error.statusCode >= 500)) {
      return true;
    }
  }
  return false;
}

export class FailoverEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #primary: EmailTransport;
  readonly #fallback: EmailTransport;
  readonly #shouldFailover: (error: unknown) => boolean;
  readonly #onFailover?: FailoverEmailTransportOptions["onFailover"];
  #closed = false;

  constructor(options: FailoverEmailTransportOptions) {
    this.name = options.name?.trim() || `failover(${options.primary.name}->${options.fallback.name})`;
    this.#primary = options.primary;
    this.#fallback = options.fallback;
    this.#shouldFailover = options.shouldFailover ?? defaultShouldFailover;
    this.#onFailover = options.onFailover;
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    this.#assertOpen();
    try {
      const result = await this.#primary.send(message);
      return this.#wrapResult(result);
    } catch (error) {
      if (message.signal?.aborted || !this.#shouldFailover(error)) {
        throw error;
      }
      this.#notifyFailover(error);
      const fallbackResult = await this.#fallback.send(message);
      return this.#wrapResult(fallbackResult);
    }
  }

  async sendBatch(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]> {
    this.#assertOpen();
    if (messages.length === 0) {
      return Object.freeze([]);
    }
    const results: EmailSendResult[] = [];
    for (const message of messages) {
      results.push(await this.send(message));
    }
    return Object.freeze(results);
  }

  async verify(): Promise<void> {
    this.#assertOpen();
    // Healthy as long as at least one channel passes verification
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
    // Preserve EmailSendResult.transport === this.name to satisfy contract tests
    return Object.freeze({
      ...result,
      transport: this.name,
      response: {
        delegatedTransport: result.transport,
        raw: result.response,
      },
    });
  }

  #notifyFailover(error: unknown): void {
    try {
      this.#onFailover?.({
        from: this.#primary.name,
        to: this.#fallback.name,
        error,
      });
    } catch {
      // Isolate alerting errors so fallback delivery proceeds unaffected
    }
  }
}

// --- Runnable failover demo ---
if (import.meta.main) {
  const brokenPrimary: EmailTransport = {
    name: "resend-primary",
    async send() {
      throw new EmailTransportError("resend-primary", "Upstream service unavailable", {
        retryable: true,
        statusCode: 503,
      });
    },
  };

  const smtpFallback = new MemoryEmailTransport({ name: "smtp-fallback" });

  await using mailer = createMailer({
    from: "no-reply@example.com",
    ownsTransport: true,
    transport: new FailoverEmailTransport({
      primary: brokenPrimary,
      fallback: smtpFallback,
      onFailover: ({ from, to }) => console.warn(`[failover] ${from} failed; switching to ${to}`),
    }),
  });

  const result = await mailer.send({
    to: "ops@example.com",
    subject: "Alert Notification",
    text: "Delivered smoothly via fallback even while primary returned 503.",
  });

  console.log("Final delivery result:", {
    id: result.id,
    transport: result.transport,
    actualChannel: (result.response as { delegatedTransport: string }).delegatedTransport,
    fallbackOutboxSize: smtpFallback.size,
  });
}
```

---

## 4. Example 3: Custom `onBeforeSend` Hook, `EmailObserver` & `EmailClock`

### 4.1 `onBeforeSend`: Injecting Tenant, Unsubscribe & Trace Headers

`onBeforeSend` executes synchronously after normalization and right before transport delivery, receiving `{ headers, to, subject }`:

- **Automatic CRLF/NUL re-validation**: every header added or mutated on `message.headers` is re-validated against RFC 5322 header-name rules and CRLF/NUL injection before sending (invalid characters throw `EmailValidationError`).
- **Exception isolation**: if the hook itself throws, `Mailer` logs a warning and **rolls back to the original headers** so delivery is never blocked by side-channel logic.
- **Built-in trace propagator**: compose seamlessly with `emailTraceHook()` from [`@sunxjs/logger`](/en/ops/logger) to propagate `traceparent` and `X-Request-Id` from `AsyncLocalStorage`.

```ts
import { type EmailBeforeSendHook } from "@sunxjs/email";
import { emailTraceHook } from "@sunxjs/logger";

export function createTenantEmailHook(getTenantId: () => string | undefined): EmailBeforeSendHook {
  const traceHook = emailTraceHook();

  return (ctx) => {
    // 1. Inject W3C traceparent & X-Request-Id (never overwrites explicit headers)
    traceHook(ctx);

    // 2. Attach multi-tenant correlation header
    const tenantId = getTenantId();
    if (tenantId && !ctx.headers["X-Tenant-Id"]) {
      ctx.headers["X-Tenant-Id"] = tenantId;
    }

    // 3. Add RFC 8058 one-click unsubscribe headers when not explicitly provided
    if (!ctx.headers["List-Unsubscribe"]) {
      ctx.headers["List-Unsubscribe"] = "<https://example.com/unsubscribe>";
      ctx.headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
  };
}
```

### 4.2 `EmailObserver`: Zero-PII Metrics Collection (`observer` / `observers[]`)

After every `send`, `sendBatch`, `verify`, or `close` operation, `Mailer` dispatches a frozen `EmailObservation` to all configured observers:

```ts
export interface EmailObservation {
  readonly operation: "send" | "sendBatch" | "verify" | "close";
  readonly transport: string;
  readonly outcome: "success" | "error";
  readonly durationMs: number;
  readonly recipientCount?: number; // total to + cc + bcc count, zero email addresses
  readonly messageCount?: number;
  readonly error?: unknown;
}
```

Observations **never include recipient email addresses, subjects, or message bodies**, keeping telemetry strictly zero-PII. Both synchronous exceptions and rejected promises from any observer are isolated independently. Alongside the built-in `emailTelemetry(telemetry)` adapter from [`@sunxjs/observability`](/en/ops/observability), writing a custom metrics observer takes just a few lines:

```ts
import { EmailError, type EmailObserver } from "@sunxjs/email";

export function createMetricsObserver() {
  const stats = {
    sentMessages: 0,
    sentRecipients: 0,
    errorsByType: new Map<string, number>(),
    latenciesMs: [] as number[],
  };

  const observer: EmailObserver = {
    onOperation(obs) {
      stats.latenciesMs.push(obs.durationMs);

      if (obs.outcome === "success") {
        stats.sentMessages += obs.messageCount ?? 0;
        stats.sentRecipients += obs.recipientCount ?? 0;
        return;
      }

      const errorType = obs.error instanceof EmailError ? obs.error.name : "UnknownError";
      stats.errorsByType.set(errorType, (stats.errorsByType.get(errorType) ?? 0) + 1);
    },
  };

  return { observer, stats };
}
```

### 4.3 `EmailClock`: Sub-Millisecond Deterministic Retry Tests

Real timers make retry tests slow and flaky on CI. Injecting a fake `EmailClock` via `MailerOptions.clock` lets you assert exact backoff delays and `AbortSignal` cancellation in under a millisecond:

```ts
// retry-clock.test.ts — run with: bun test retry-clock.test.ts
import { describe, expect, test } from "bun:test";
import {
  createMailer,
  EmailTransportError,
  type EmailClock,
  type EmailTransport,
} from "@sunxjs/email";

function createFakeClock() {
  let monotonic = 0;
  const sleptMs: number[] = [];

  const clock: EmailClock = {
    now: () => 1_700_000_000_000 + monotonic,
    monotonicNow: () => monotonic,
    async sleep(ms: number, signal?: AbortSignal) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Aborted");
      }
      sleptMs.push(ms);
      monotonic += ms;
    },
  };

  return { clock, sleptMs };
}

describe("Deterministic exponential backoff", () => {
  test("backs off 200ms -> 400ms and succeeds on attempt 3", async () => {
    const { clock, sleptMs } = createFakeClock();
    let attempts = 0;

    const flakyTransport: EmailTransport = {
      name: "flaky-http",
      async send(message) {
        attempts++;
        if (attempts < 3) {
          throw new EmailTransportError("flaky-http", "Rate limited", {
            retryable: true,
            statusCode: 429,
          });
        }
        return {
          id: "msg_ok_3",
          transport: "flaky-http",
          accepted: message.to.map((item) => item.address),
        };
      },
    };

    const mailer = createMailer({
      from: "no-reply@example.com",
      transport: flakyTransport,
      clock,
      retry: { maxAttempts: 3, delayMs: 200, maxDelayMs: 2_000, jitter: false },
    });

    const result = await mailer.send({
      to: "user@example.com",
      subject: "Retry demo",
      text: "Hello",
    });

    expect(result.id).toBe("msg_ok_3");
    expect(attempts).toBe(3);
    expect(sleptMs).toEqual([200, 400]);
  });
});
```

---

## 5. Official Contract Test Suite (`@sunxjs/email/testing`)

Whenever you build a custom `EmailTransport`, run `verifyEmailTransportContract(transport, options)` from `@sunxjs/email/testing`. It is test-framework agnostic and automatically validates **6 core contract areas**:

1. **Transport shape**: non-empty `name` string and callable `send()`;
2. **Single full-featured message**: `text` + `html` + custom `headers` + `tags` + `idempotencyKey`, asserting non-empty `id`, `transport === transport.name`, and `accepted` addresses;
3. **Multi-recipient delivery**: `to` array + `cc` + `bcc` + `replyTo`;
4. **Attachments & inline `cid:` images**: UTF-8 text attachment plus binary inline PNG with `cid`;
5. **Optional `sendBatch()`**: empty array `[]` returns empty array, and multi-item batch results align with inputs;
6. **Optional `verify()` & idempotent `close()`**: auto-probes `verify()` when omitted (accepting `EmailCapabilityError`); calls `close()` twice when `close: true` to enforce idempotency.

### `EmailTransportContractOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `from` | `EmailAddressInput` | `{ name: "Sunx Contract", address: "sender@example.com" }` | Sender address used in contract cases |
| `to` | `EmailAddressInput` | `"recipient@example.com"` | Primary recipient used in contract cases |
| `sendBatch` | `boolean` | `typeof transport.sendBatch === "function"` | Whether to verify native `sendBatch()` |
| `verify` | `boolean` | `undefined` (auto-probe) | `true` requires success; `false` skips; omitted allows `EmailCapabilityError` |
| `close` | `boolean` | `false` | When `true`, invokes `close()` twice to verify idempotency |

### Complete `bun test` Contract Example

Here is a runnable `bun test` suite verifying both `PostmarkEmailTransport` (with an offline mock `fetch`) and `FailoverEmailTransport`:

```ts
// custom-transports.contract.test.ts — run with: bun test custom-transports.contract.test.ts
import { describe, test } from "bun:test";
import { MemoryEmailTransport } from "@sunxjs/email";
import { verifyEmailTransportContract } from "@sunxjs/email/testing";
import { FailoverEmailTransport } from "./failover-transport.ts";
import { PostmarkEmailTransport, type FetchLike } from "./postmark-transport.ts";

function createMockPostmarkFetch(): FetchLike {
  let seq = 0;
  return async (input, init) => {
    const url = String(input);

    if (url.endsWith("/server")) {
      return Response.json({ ID: 1, Name: "Sunx Test Server" });
    }

    if (url.endsWith("/email/batch")) {
      const items = JSON.parse(String(init?.body ?? "[]")) as unknown[];
      return Response.json(
        items.map(() => ({
          MessageID: `pm_batch_${++seq}`,
          ErrorCode: 0,
          Message: "OK",
        })),
      );
    }

    if (url.endsWith("/email")) {
      return Response.json({
        MessageID: `pm_single_${++seq}`,
        ErrorCode: 0,
        Message: "OK",
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

describe("Custom EmailTransport Contract Verification", () => {
  test("PostmarkEmailTransport passes send, batch, and verify contracts", async () => {
    const transport = new PostmarkEmailTransport({
      serverToken: "pm-test-token",
      fetch: createMockPostmarkFetch(),
    });

    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: false,
    });
  });

  test("FailoverEmailTransport passes send, batch, verify, and idempotent close contracts", async () => {
    const transport = new FailoverEmailTransport({
      primary: new MemoryEmailTransport({ name: "primary-mem" }),
      fallback: new MemoryEmailTransport({ name: "fallback-mem" }),
    });

    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: true,
    });
  });
});
```

---

## Navigation

- [Architecture & Quick Start](./)
- [Templates, Safety & Async Queues](./templates-and-safety)
