---
title: Mailer API & Sending Messages
---

# `Mailer` API & Sending Messages

`Mailer` is the single application-facing facade in `@sunxjs/email`. It unifies address normalization, attachment encoding and limits, chunked & bounded-concurrency batch delivery, selective exponential retries, and cooperative `AbortSignal` cancellation.

---

## 1. `Mailer` Class API Reference

| Member | Signature | Description |
|---|---|---|
| `closed` | `get closed(): boolean` | Whether this `Mailer` instance has been closed |
| `transportName` | `get transportName(): string` | Name exposed by the underlying `EmailTransport` |
| `send()` | `send(message: EmailMessage): Promise<EmailSendResult>` | Validates, normalizes, and sends a single email with configured retry policy |
| `sendBatch()` | `sendBatch(messages: readonly EmailMessage[]): Promise<readonly EmailSendResult[]>` | Fail-fast validates all items, then dispatches via native chunked `sendBatch()` or bounded-concurrency fallback |
| `sendTemplate()` | `sendTemplate(name, data, message: EmailTemplateMessage): Promise<EmailSendResult>` | Renders a registered template, merges message overrides, and delivers the email |
| `registerTemplate()` | `registerTemplate<T>(name: string, renderer: EmailTemplateRenderer<T>): this` | Registers or replaces a named template at runtime (chainable) |
| `hasTemplate()` | `hasTemplate(name: string): boolean` | Returns `true` if a template with the given name is registered |
| `verify()` | `verify(): Promise<void>` | Verifies transport connectivity/credentials; throws `EmailCapabilityError` if unsupported |
| `close()` | `close(): Promise<void>` | Idempotently drains in-flight sends and closes the underlying transport if `ownsTransport` is `true` |
| `dispose()` / `[Symbol.asyncDispose]()` | `Promise<void>` | Aliases `close()` for Core `Disposable` and `await using` support |
| `onApplicationShutdown()` / `onModuleDestroy()` | `Promise<void>` | `@sunxjs/core` shutdown and startup-rollback hooks; alias `close()` |

---

## 2. Message Contract: `EmailMessage` & Address Formats

### Three Accepted Address Formats (`EmailAddressInput`)

Every address field (`from`, `to`, `cc`, `bcc`, `replyTo`, `overrideTo`) accepts all three forms and normalizes them into frozen `NormalizedEmailAddress` objects (`{ name?: string; address: string }`):

1. **Bare email string**: `"alice@example.com"`
2. **RFC 5322 display-name string**: `"Sunx Billing <billing@example.com>"` (special characters like commas, dots, and quotes are automatically escaped and quoted when formatted)
3. **Structured object**: `{ name: "Bob, Finance", address: "bob@example.com" }`

### `EmailMessage` Field Reference

`EmailMessage` requires at least one non-empty body (`text` or `html`):

| Field | Type | Required | Description |
|---|---|---|---|
| `from` | `EmailAddressInput` | No (required if no default `from`) | Sender address; falls back to `MailerOptions.from` |
| `to` | `EmailAddressInput \| readonly EmailAddressInput[]` | **Yes** | Primary recipient(s); at least one valid address required |
| `cc` | `EmailAddressInput \| readonly EmailAddressInput[]` | No | Carbon-copy recipients |
| `bcc` | `EmailAddressInput \| readonly EmailAddressInput[]` | No | Blind carbon-copy recipients |
| `replyTo` | `EmailAddressInput \| readonly EmailAddressInput[]` | No | Reply-to address(es); falls back to `MailerOptions.replyTo` |
| `subject` | `string` | **Yes** | Non-empty subject line (trimmed, rejects `\r`, `\n`, `\0`) |
| `text` | `string` | At least one of `text` / `html` | Plain-text message body |
| `html` | `string` | At least one of `text` / `html` | HTML message body |
| `attachments` | `readonly EmailAttachmentInput[]` | No | Attachments bounded by `maxAttachments` and `maxTotalAttachmentBytes` |
| `headers` | `Readonly<Record<string, string>>` | No | Custom headers merged case-insensitively with defaults (per-message wins) |
| `tags` | `readonly EmailTag[]` | No | Business tags `{ name: string; value: string }` (used by Resend, Webhook, etc.) |
| `idempotencyKey` | `string` | No | Idempotency key forwarded to supporting transports to prevent duplicate delivery |
| `signal` | `AbortSignal` | No | Aborts both in-flight transport requests and retry backoff waits |
| `transportOptions` | `Readonly<Record<string, unknown>>` | No | Provider-specific pass-through options (e.g., Resend `scheduled_at`) |

### `EmailSendResult` Return Object

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique delivery ID returned by the transport |
| `transport` | `string` | Name of the transport that delivered the message |
| `accepted` | `readonly string[]` | Recipient email addresses accepted by the transport |
| `rejected` | `readonly string[] \| undefined` | Recipient email addresses rejected by the transport (e.g., partial SMTP rejection) |
| `response` | `unknown` | Raw transport response payload for auditing or diagnostics |

---

## 3. Attachments & Inline `cid:` Images (`EmailAttachmentInput`)

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `filename` | `string` | **Yes** | — | Non-empty filename (rejects all ASCII control characters) |
| `content` | `string \| Uint8Array \| ArrayBuffer \| ArrayBufferView \| Blob` | **Yes** | — | Payload copied into an isolated `Uint8Array` so caller mutations cannot corrupt queued mail |
| `contentType` | `string` | No | Inferred from extension | Covers 30+ common types (`pdf`, `csv`, `png`, `jpg`, `webp`, `zip`, `ics`, `docx`, etc.); falls back to `application/octet-stream` |
| `cid` | `string` | No | `undefined` | Inline Content-ID referenced in HTML via `<img src="cid:..." />` |
| `encoding` | `"utf8" \| "base64"` | No | `"utf8"` | Decoding mode when `content` is a string; `"base64"` performs strict format validation |

:::info Attachment Caps & Zero-Copy Base64

- Default ceilings are **`maxAttachments: 20`** and **`maxTotalAttachmentBytes: 25 MiB`** (configurable on `MailerOptions`). Violations fail immediately with `EmailValidationError` before any network call.
- `ResendEmailTransport` and `WebhookEmailTransport` encode attachment slices directly via `Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")`, avoiding extra full-buffer copies for large binaries.

:::

---

## 4. Complete Example: Rich Mail, Attachments, Inline `cid:`, Batch & `verify()`

Save as `demo-email.ts` and run `bun run demo-email.ts`:

```ts
// demo-email.ts — run with: bun run demo-email.ts
import { createMailer, MemoryEmailTransport } from "@sunxjs/email";

const transport = new MemoryEmailTransport({ maxMessages: 100 });

await using mailer = createMailer({
  transport,
  ownsTransport: true,
  from: { name: "Sunx Billing", address: "billing@example.com" },
  replyTo: "Support <support@example.com>",
  headers: { "X-App-Env": "demo" },
});

// 1. Connectivity check (Memory / Log / SMTP pass; Resend / Webhook throw EmailCapabilityError)
await mailer.verify();

// 2. Full-featured email: multiple recipients, text + HTML, attachments, inline cid:, tags & idempotencyKey
const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const receipt = await mailer.send({
  to: [
    "alice@example.com",
    { name: "Bob, Finance", address: "bob@example.com" },
  ],
  cc: ["Audit <audit@example.com>"],
  bcc: ["archive@example.com"],
  replyTo: ["billing-help@example.com"],
  subject: "Your March 2026 Statement is Ready",
  text: "Hello, your March 2026 statement is attached to this email.",
  html: [
    '<p>Hello, please find your <strong>March 2026 statement</strong> attached.</p>',
    '<p><img src="cid:brand-logo@sunx" alt="Sunx Logo" /></p>',
  ].join(""),
  attachments: [
    // UTF-8 text attachment; contentType auto-inferred as text/csv; charset=utf-8
    {
      filename: "statement-2026-03.csv",
      content: "item,amount\nCloud Hosting,199.00\n",
    },
    // Base64 string attachment (strictly validated and decoded into Uint8Array)
    {
      filename: "notes.txt",
      content: Buffer.from("Paid via auto-debit.\n").toString("base64"),
      encoding: "base64",
    },
    // Inline binary image referenced in HTML via cid:brand-logo@sunx
    {
      filename: "logo.png",
      content: pngHeader,
      contentType: "image/png",
      cid: "brand-logo@sunx",
    },
  ],
  headers: { "X-Invoice-Id": "inv_202603_001" },
  tags: [
    { name: "category", value: "billing" },
    { name: "month", value: "2026-03" },
  ],
  idempotencyKey: "invoice-2026-03-001",
});

console.log("Single email sent:", {
  id: receipt.id,
  transport: receipt.transport,
  accepted: receipt.accepted,
});

// 3. Batch delivery (fail-fast validation + native chunking or bounded concurrency)
const batchResults = await mailer.sendBatch([
  {
    to: "user1@example.com",
    subject: "Scheduled Maintenance Notice",
    text: "Maintenance starts Sunday at 02:00 UTC for 10 minutes.",
    idempotencyKey: "maint-202603-u1",
  },
  {
    to: "user2@example.com",
    subject: "Scheduled Maintenance Notice",
    text: "Maintenance starts Sunday at 02:00 UTC for 10 minutes.",
    idempotencyKey: "maint-202603-u2",
  },
]);

console.log("Batch delivered count:", batchResults.length);
console.log("Outbox size:", transport.size);
```

---

## 5. `sendBatch()`: Chunking, Concurrency Fallback & Partial Results

`mailer.sendBatch(messages)` delivers consistent guarantees regardless of transport capabilities:

1. **Fail-fast full validation**: every message is validated and normalized (including `onBeforeSend`) before dispatching the first email. Any invalid entry throws `EmailValidationError` immediately with zero partial delivery.
2. **Native chunked batching**: when the transport implements `sendBatch()`, `Mailer` chunks inputs by `transport.maxBatchSize` (e.g., `100` for `ResendEmailTransport`) and retries chunk-by-chunk. When retries are enabled and a chunk's first message lacks an `idempotencyKey`, `Mailer` assigns a stable UUID key to that chunk so retries never duplicate previously committed chunks.
3. **Bounded-concurrency fallback**: when the transport does not implement `sendBatch()` (`LogEmailTransport`, `WebhookEmailTransport`, `SmtpEmailTransport`), `Mailer` runs a bounded worker pool of size `batchConcurrency` (default **`5`**) and preserves result ordering.
4. **Partial-result recovery**: if a batch fails partway through, the thrown `EmailTransportError` attaches all already-succeeded `EmailSendResult` items on **`error.results`**:

```ts
import { EmailTransportError } from "@sunxjs/email";

try {
  await mailer.sendBatch(messages);
} catch (error) {
  if (error instanceof EmailTransportError && error.results) {
    console.warn(`Batch failed mid-way; ${error.results.length} emails already succeeded.`);
    // Record committed items from error.results before retrying remaining messages
  }
  throw error;
}
```

---

## 6. Selective Exponential Retry & `AbortSignal` Cancellation

Transient network blips, HTTP `429` rate limits, and upstream `5xx` errors benefit from automatic retries — whereas invalid addresses, `401` auth failures, or SMTP `550` bounces should fail immediately. `Mailer` retries **only** when an `EmailTransportError` explicitly sets `retryable === true`.

### `EmailRetryOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `maxAttempts` | `number` | `1` (retries off by default) | Maximum total attempts including the initial call (positive integer) |
| `delay` | `number` | `200` | Base delay in milliseconds before the first retry (non-negative integer) |
| `maxDelay` | `number` | `Math.max(5000, delay)` | Upper cap on backoff delay in milliseconds (must be `>= delay`) |
| `jitter` | `boolean` | `true` | Applies random `[0.5x, 1.0x]` jitter to avoid thundering-herd spikes |

Backoff wait after failed attempt `attempt`:

```ts
const exponential = Math.min(maxDelay, delay * 2 ** (attempt - 1));
const wait = jitter
  ? Math.round(exponential * (0.5 + Math.random() * 0.5))
  : exponential;
```

### Retry Rules & Cooperative Cancellation

- **Retries run only when all three hold**: `attempt < maxAttempts`, `error instanceof EmailTransportError && error.retryable`, and `!signal?.aborted`.
- **Never retried**: `EmailValidationError`, `EmailTemplateError`, `EmailClosedError`, `EmailCapabilityError`, any `EmailTransportError` with `retryable: false` (HTTP `400`/`401`/`403`/`422`, SMTP `5xx`), or an already-aborted `AbortSignal`.
- **Cooperative cancellation**: passing `signal: AbortSignal.timeout(5_000)` (or a queue's `job.signal`) aborts both in-flight HTTP/SMTP requests and pending retry sleeps. In `sendBatch()`, distinct `AbortSignal`s in a chunk are automatically combined. All internal timers call `.unref?.()` so they never block graceful process exit.

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(new Error("Request deadline exceeded")), 5_000);

await mailer.send({
  to: "ada@example.com",
  subject: "Time-Sensitive Notice",
  text: "This send aborts automatically if not completed within 5 seconds.",
  signal: controller.signal,
});
```

---

## Next Steps

- [Built-in Transports](/en/infra/email/transports) — Explore all 5 built-in and subpath transports with full option tables.
- [Templates & Delivery Safety](/en/infra/email/templates-and-safety) — Learn typed templates, `escapeHtml()`, `overrideTo`, and async queue offloading.
