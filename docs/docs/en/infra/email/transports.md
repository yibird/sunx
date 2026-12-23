---
title: Built-in Transports
---

# Built-in Transports

`@sunxjs/email` ships with 5 built-in transports covering unit testing, local development, modern HTTP APIs, internal gateways, and traditional SMTP. Four of them have **zero third-party runtime dependencies**; only `SmtpEmailTransport` lazily loads the optional peer dependency `nodemailer`.

---

## Side-by-Side Comparison

| Transport | Import Path | Runtime Dependency | `sendBatch()` | `verify()` | `close()` | Typical Use Case |
|---|---|---|---|---|---|---|
| `MemoryEmailTransport` | `@sunxjs/email` | None | Native | Yes | Idempotent (preserves `outbox`) | Unit & integration tests |
| `LogEmailTransport` | `@sunxjs/email` | None | Bounded concurrency (default 5) | Yes | No-op | Local development & structured audit logs |
| `ResendEmailTransport` | `@sunxjs/email/resend` | Native `fetch` | Native (100 per chunk) | Throws `EmailCapabilityError` | No-op | Modern transactional email HTTP API |
| `WebhookEmailTransport` | `@sunxjs/email/webhook` | Native `fetch` | Bounded concurrency (default 5) | Throws `EmailCapabilityError` | No-op | Internal mail gateways, Mailpit, notification APIs |
| `SmtpEmailTransport` | `@sunxjs/email/smtp` | Optional peer `nodemailer` | Bounded concurrency (default 5) | Yes (`transporter.verify()`) | Idempotently closes owned pool | Corporate SMTP, Postfix, AWS SES SMTP |

---

## 1. `MemoryEmailTransport` (`@sunxjs/email`)

Zero-dependency in-memory transport backed by a ring buffer with **O(1) appends and FIFO eviction**, keeping long-running dev or test processes memory-bounded.

### `MemoryEmailTransportOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `maxMessages` | `number` | `1000` | Maximum stored messages (positive integer or `Infinity`); evicts oldest FIFO |
| `maxBytes` | `number` | `Infinity` | Maximum estimated total bytes (subject + bodies + headers + attachments); evicts oldest FIFO |
| `name` | `string` | `"memory"` | Custom transport identifier |

### Inspection API

- `transport.outbox`: frozen `readonly MemoryEmailRecord[]` in FIFO order (`{ id, sentAt, message }`)
- `transport.size`: current number of stored messages
- `transport.usedBytes`: current estimated byte usage (tracked when `maxBytes` is finite)
- `transport.last()`: most recently sent `MemoryEmailRecord | undefined`
- `transport.findByRecipient(address)`: case-insensitive search across `to`, `cc`, and `bcc`
- `transport.clear()`: empties the outbox
- `transport.close()`: idempotently closes the transport (rejecting future sends with `EmailClosedError`) while **preserving `outbox`** for post-shutdown assertions

```ts
import { createMailer, MemoryEmailTransport } from "@sunxjs/email";

const transport = new MemoryEmailTransport({
  maxMessages: 500,
  maxBytes: 10 * 1024 * 1024,
});

const mailer = createMailer({
  transport,
  ownsTransport: true,
  from: "no-reply@example.com",
});

await mailer.send({
  to: "ada@example.com",
  subject: "Activate Your Account",
  text: "Click the link to activate your account.",
});

console.log(transport.size); // 1
console.log(transport.last()?.message.subject); // "Activate Your Account"
console.log(transport.findByRecipient("ADA@example.com").length); // 1
transport.clear();
```

---

## 2. `LogEmailTransport` (`@sunxjs/email`)

Development transport emitting structured `email.log.sent` events through `@sunxjs/core`'s `Logger`. **By default it omits email bodies** (logging `textLength`, `htmlLength`, recipient counts, attachment count, and `subject` only) so verification codes and reset links never leak into logs.

### `LogEmailTransportOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `logger` | `Logger` | Inherits `Mailer`'s package logger; auto-created when standalone | Core Logger instance |
| `level` | `"debug" \| "info"` | `"info"` | Log level used when recording deliveries |
| `includeBody` | `boolean` | `false` | Whether to include full `text`/`html` bodies in log context |
| `name` | `string` | `"log"` | Custom transport identifier |

```ts
import { createLogger } from "@sunxjs/core";
import { createMailer, LogEmailTransport } from "@sunxjs/email";

const transport = new LogEmailTransport({
  logger: createLogger({ level: "info" }),
  level: "info",
  includeBody: false, // keep false in shared/staging environments
});

const mailer = createMailer({
  transport,
  from: "dev@example.com",
});

await mailer.send({
  to: "tester@example.com",
  subject: "Local Dev Test",
  text: "OTP: 123456",
});
```

---

## 3. `ResendEmailTransport` (`@sunxjs/email/resend`)

Zero-dependency Resend HTTP API transport powered by native `fetch`:

- Single sends call `POST /emails` with `Idempotency-Key`, `tags`, `headers`, zero-copy Base64 attachments (`content_type` and inline `content_id`), and `transportOptions` (such as `scheduled_at`);
- Batch sends call `POST /emails/batch` with `maxBatchSize = 100` auto-chunking and attach completed chunks to `EmailTransportError.results` on mid-batch failure;
- Classifies HTTP `408`, `429`, `>= 500`, timeouts, and network errors as `retryable: true`; classifies `4xx` auth/payload errors and caller aborts as `retryable: false`;
- Does not implement `verify()` (`mailer.verify()` throws `EmailCapabilityError`).

### `ResendEmailTransportOptions`

| Option | Type | Required | Default | Description |
|---|---|---|---|---|
| `apiKey` | `string` | **Yes** | — | Resend API key (validated against header injection) |
| `baseUrl` | `string` | No | `"https://api.resend.com"` | API base URL (override for private proxies or test stubs) |
| `timeout` | `number` | No | `10000` | Per-request timeout in milliseconds (positive integer) |
| `fetch` | `ResendFetchLike` | No | `globalThis.fetch` | Custom `fetch` implementation for offline unit tests |
| `name` | `string` | No | `"resend"` | Custom transport identifier |

```ts
import { createMailer } from "@sunxjs/email";
import { ResendEmailTransport } from "@sunxjs/email/resend";

const mailer = createMailer({
  from: { name: "Sunx", address: "no-reply@example.com" },
  transport: new ResendEmailTransport({
    apiKey: process.env.RESEND_API_KEY!,
    timeout: 10_000,
  }),
  retry: { maxAttempts: 3, delay: 250, maxDelay: 2_000, jitter: true },
});

await mailer.send({
  to: "ada@example.com",
  subject: "Shipment Reminder",
  text: "Your package ships tomorrow.",
  idempotencyKey: "ship-remind-order-9001",
  // Pass Resend-specific options such as scheduled delivery
  transportOptions: {
    scheduled_at: "2026-04-01T09:00:00Z",
  },
});
```

---

## 4. `WebhookEmailTransport` (`@sunxjs/email/webhook`)

Zero-dependency generic HTTP webhook transport built on native `fetch` — ideal for internal mail gateways, Mailpit, or enterprise notification APIs.

- Serializes `NormalizedEmailMessage` into a structured JSON body with Base64-encoded attachments;
- Supports static `headers` plus a per-request sync or async `sign(body)` hook (e.g., HMAC-SHA256), with returned headers validated against CRLF/NUL injection;
- Forwards `Idempotency-Key` when present;
- Resolves `EmailSendResult.id` in order: JSON `id` → JSON `messageId` → `x-message-id` response header → generated `whk_<uuid>`;
- Classifies HTTP `408`, `429`, `>= 500`, timeouts, and network errors as `retryable: true`.

### `WebhookEmailTransportOptions`

| Option | Type | Required | Default | Description |
|---|---|---|---|---|
| `url` | `string` | **Yes** | — | Target webhook URL (`http:` or `https:` only) |
| `method` | `"POST" \| "PUT"` | No | `"POST"` | HTTP method |
| `headers` | `Readonly<Record<string, string>>` | No | `Content-Type` / `Accept: application/json` | Static headers attached to every request |
| `timeout` | `number` | No | `10000` | Per-request timeout in milliseconds (positive integer) |
| `fetch` | `WebhookFetchLike` | No | `globalThis.fetch` | Custom `fetch` implementation for offline tests |
| `sign` | `WebhookSignHook` | No | `undefined` | Request-signing hook `(body: string) => Record<string, string> \| Promise<...>` |
| `name` | `string` | No | `"webhook"` | Custom transport identifier |

```ts
import { createMailer } from "@sunxjs/email";
import { WebhookEmailTransport } from "@sunxjs/email/webhook";

const webhook = new WebhookEmailTransport({
  url: "https://mail-gateway.internal/v1/send",
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.GATEWAY_TOKEN!}`,
    "X-Service": "billing",
  },
  timeout: 8_000,
  sign: (body) => ({
    "X-Signature-256": new Bun.CryptoHasher("sha256", process.env.WEBHOOK_SECRET!)
      .update(body)
      .digest("hex"),
  }),
});

const mailer = createMailer({
  from: "billing@example.com",
  transport: webhook,
  retry: { maxAttempts: 3, delay: 300, maxDelay: 3_000 },
});
```

---

## 5. `SmtpEmailTransport` (`@sunxjs/email/smtp`)

Connects to corporate SMTP servers, self-hosted Postfix, or AWS SES SMTP. Dynamically runs `import("nodemailer")` only on the first `send()` or `verify()` call; if `nodemailer` is not installed, it throws an `EmailConfigurationError` with explicit install instructions.

### `SmtpEmailTransportOptions`

At least one of `host`, `url`, `transporter`, or `createTransport` is required:

| Option | Type | Default | Description |
|---|---|---|---|
| `host` | `string` | `undefined` | SMTP hostname (e.g. `"smtp.example.com"`) |
| `port` | `number` | `undefined` | Port (`1`–`65535`; typically `587` STARTTLS or `465` implicit TLS) |
| `secure` | `boolean` | `undefined` | Use implicit TLS (`true` for port `465`) |
| `auth` | `{ user: string; pass: string }` | `undefined` | Username and password credentials |
| `pool` | `boolean` | `undefined` | Enable nodemailer connection pooling |
| `tls` | `Readonly<Record<string, unknown>>` | `undefined` | Options forwarded to the underlying TLS socket |
| `connectionTimeout` | `number` | `undefined` | TCP connection timeout in milliseconds (positive integer) |
| `greetingTimeout` | `number` | `undefined` | SMTP greeting timeout in milliseconds (positive integer) |
| `socketTimeout` | `number` | `undefined` | Socket idle timeout in milliseconds (positive integer) |
| `url` | `string` | `undefined` | SMTP connection URL (e.g. `"smtps://user:pass@smtp.example.com:465"`) |
| `transporter` | `SmtpTransporterLike` | `undefined` | Pre-built nodemailer transporter (defaults `ownsTransporter` to `false`) |
| `createTransport` | `SmtpCreateTransport` | Lazy `nodemailer.createTransport` | Custom factory function for offline unit testing |
| `ownsTransporter` | `boolean` | `true` when created internally; `false` when injected | Whether `SmtpEmailTransport.close()` closes the underlying transporter |
| `name` | `string` | `"smtp"` | Custom transport identifier |

### SMTP Error Classification

- **Retryable (`retryable: true`)**: SMTP `4xx` response codes (`421`, `450`, `451`, `452`) and transient network codes `ECONNECTION`, `ETIMEDOUT`, `ESOCKET`, `ECONNRESET`, `ECONNREFUSED`, `EPIPE`, `EAI_AGAIN`, `ENOTFOUND`, `ETIME`.
- **Non-retryable (`retryable: false`)**: permanent SMTP `5xx` errors (`550 User unknown`, `535 Auth failed`) and caller `AbortSignal` cancellations.

```ts
import { createMailer } from "@sunxjs/email";
import { SmtpEmailTransport } from "@sunxjs/email/smtp";

const smtp = new SmtpEmailTransport({
  host: "smtp.example.com",
  port: 587,
  secure: false,
  pool: true,
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
  auth: {
    user: process.env.SMTP_USER!,
    pass: process.env.SMTP_PASS!,
  },
});

await using mailer = createMailer({
  from: { name: "Sunx Mail", address: "no-reply@example.com" },
  transport: smtp,
  // Explicitly transfer lifecycle ownership so Mailer.close() closes the SMTP pool
  ownsTransport: true,
  retry: { maxAttempts: 3, delay: 500, maxDelay: 5_000 },
});

await mailer.verify();
```

:::info Offline Unit Testing `SmtpEmailTransport`

You do not need a live SMTP server or even `nodemailer` installed in unit tests: inject a lightweight stub via `transporter` or `createTransport` implementing `sendMail()` (and optionally `verify()` / `close()`) to test SMTP integration 100% offline.

:::

---

## Next Steps

- [Templates & Delivery Safety](/en/infra/email/templates-and-safety) — Deep dive into typed templates, `escapeHtml()`, CRLF guards, `overrideTo` redirects, and `@sunxjs/queue` offloading.
- [Custom Transports, Observability & Errors](/en/infra/email/custom-extensions) — Build a custom HTTP transport or failover wrapper.
