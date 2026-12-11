---
title: Templates, Safety & Async Queues
---

# Templates, Safety & Async Queues

Sending a single email is trivial; keeping email delivery **safe from injection attacks, incapable of emailing real customers from staging, bounded against huge attachments, and decoupled from API request latency** is what separates prototypes from production systems. This chapter covers `@sunx/email`'s four production guardrails: typed templates with XSS defense, built-in safety rails, selective exponential retry, and async queue delivery with `@sunx/queue`.

---

## 1. Typed Template Registry & XSS Defense

`@sunx/email` does not lock you into a heavy template engine. A template is simply a typed synchronous or asynchronous renderer function (`EmailTemplateRenderer<T>`):

```ts
export interface EmailTemplateOutput {
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type EmailTemplateRenderer<T = any> = (
  data: T,
) => EmailTemplateOutput | Promise<EmailTemplateOutput>;
```

### Registration, Lookup & Override Precedence

- **Initial registration**: pass a `templates` map to `createMailer({ templates })` or `EmailModule.forRoot({ templates })`.
- **Dynamic registration & lookup**: call `mailer.registerTemplate<T>(name, renderer)` at runtime (chainable, returns `this`), and check existence with `mailer.hasTemplate(name)`.
- **Render & send**: `mailer.sendTemplate(name, data, message)` makes `subject`, `text`, and `html` optional on `message`; any field explicitly provided overrides the template's output.
- **Header merge precedence** (case-insensitive, later wins):
  `MailerOptions.headers` < `template.headers` < `message.headers` < `overrideTo` audit headers < `onBeforeSend` headers.
- **Error isolation**: missing templates, renderer exceptions, non-object return values, or non-string `subject` values are all wrapped as `EmailTemplateError` (`SXE9004`, exposing `error.template`).

### Preventing HTML Injection / XSS with `escapeHtml()`

Whenever you interpolate user-controlled values (display names, comments, order notes, URL parameters) into HTML strings, unescaped content opens HTML injection and phishing vectors. `@sunx/email` exports `escapeHtml(value)` — backed directly by Bun's native SIMD-accelerated `Bun.escapeHTML` — escaping `&`, `<`, `>`, `"`, and `'`.

### Complete Example: Reusable HTML Layout Templates + Adapting React Email

The runnable script below demonstrates a **zero-dependency branded HTML layout**, followed by a concise adapter showing how to plug in **React Email** (the exact same pattern works for MJML or Handlebars):

```ts
// demo-templates.ts — run with: bun run demo-templates.ts
import {
  createMailer,
  escapeHtml,
  MemoryEmailTransport,
  type EmailTemplateRenderer,
} from "@sunx/email";

// 1. Reusable branded HTML layout shell (zero external deps, all interpolations escaped)
function renderBrandLayout(params: {
  readonly title: string;
  readonly preview: string;
  readonly bodyHtml: string;
}): string {
  return `<!doctype html>
<html lang="en">
  <body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; color: #1f2937;">
    <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(params.preview)}</div>
    <main style="max-width:560px;margin:24px auto;padding:24px;border:1px solid #e5e7eb;border-radius:8px;">
      <h1 style="font-size:20px;margin:0 0 16px;">${escapeHtml(params.title)}</h1>
      ${params.bodyHtml}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0;" />
      <p style="font-size:12px;color:#6b7280;">This is an automated message; please do not reply directly.</p>
    </main>
  </body>
</html>`;
}

interface ResetPasswordData {
  readonly userName: string;
  readonly resetUrl: string;
  readonly expiresMinutes: number;
}

const resetPasswordTemplate: EmailTemplateRenderer<ResetPasswordData> = (data) => ({
  subject: "Reset your password",
  text: `Hi ${data.userName}, reset your password within ${data.expiresMinutes} min: ${data.resetUrl}`,
  html: renderBrandLayout({
    title: "Reset your password",
    preview: `Your reset link expires in ${data.expiresMinutes} minutes`,
    bodyHtml: [
      `<p>Hi <strong>${escapeHtml(data.userName)}</strong>,</p>`,
      `<p>Click the button below within ${data.expiresMinutes} minutes to reset your password:</p>`,
      `<p><a href="${escapeHtml(data.resetUrl)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#fff;text-decoration:none;border-radius:6px;">Reset Password</a></p>`,
    ].join(""),
  }),
  headers: {
    "X-Template-Category": "security",
  },
});

const memory = new MemoryEmailTransport();
await using mailer = createMailer({
  transport: memory,
  ownsTransport: true,
  from: { name: "Sunx Security", address: "security@example.com" },
  templates: {
    "reset-password": resetPasswordTemplate,
  },
});

// You can also register or replace templates dynamically at runtime
mailer.registerTemplate<{ readonly code: string }>("login-otp", (data) => ({
  subject: `Your verification code: ${data.code}`,
  text: `Your verification code is ${data.code} (valid for 5 minutes).`,
}));

await mailer.sendTemplate(
  "reset-password",
  {
    userName: 'Ada <script>alert("xss")</script>',
    resetUrl: "https://example.com/reset?token=abc&ref=mail",
    expiresMinutes: 15,
  },
  {
    to: "ada@example.com",
    // Optionally override template subject or append per-message headers
    headers: { "X-Flow": "self-service" },
  },
);

console.log("Has login-otp template:", mailer.hasTemplate("login-otp"));
console.log("HTML escaped safely:", memory.last()?.message.html?.includes("&lt;script&gt;"));
```

If your team builds emails with **React Email** (`@react-email/render`), bridge it directly with an async `EmailTemplateRenderer<T>` to emit both HTML and plain-text bodies:

```ts
import { render } from "@react-email/render";
import type { EmailTemplateRenderer } from "@sunx/email";
import { WelcomeEmail, type WelcomeEmailProps } from "./emails/welcome.tsx";

export const reactWelcomeTemplate: EmailTemplateRenderer<WelcomeEmailProps> = async (data) => {
  const element = WelcomeEmail(data);
  const [html, text] = await Promise.all([
    render(element),
    render(element, { plainText: true }),
  ]);

  return {
    subject: `Welcome to Sunx, ${data.userName}`,
    html,
    text,
    headers: { "X-Template-Engine": "react-email" },
  };
};

// Registers identically to hand-written templates:
// mailer.registerTemplate("welcome", reactWelcomeTemplate);
```

---

## 2. Built-In Security & Reliability Guardrails

Before any message reaches an `EmailTransport`, `Mailer` enforces non-bypassable normalization and security checks.

### 2.1 Strict CRLF / NUL Header-Injection Defense (`SXE9002`)

Attackers routinely inject `\r\nBcc: victim@evil.com` through contact forms, display names, or custom headers to execute **Email Header Injection**. `@sunx/email` scans every structured field before delivery:

- Sender & recipient addresses and display names: `from`, `to`, `cc`, `bcc`, `replyTo` (validates local part, domain labels, and TLD across bare strings, `"Name <addr>"`, and `{ name?, address }`)
- Subject: `subject` (non-empty, rejects `\r`, `\n`, `\0`)
- Headers: default `headers`, template `headers`, per-message `headers`, and headers written by `onBeforeSend` (strict RFC 5322 header-name validation; values reject `\r`, `\n`, `\0`)
- Attachment metadata: `filename`, `contentType`, `cid` (rejects all ASCII control characters)
- Business `tags` (`name` rejects control chars; `value` rejects `\r`/`\n`/`\0`) and `idempotencyKey` (rejects control chars)

Any violation — or a missing `from`, empty `to`, empty `subject`, or missing both `text` and `html` — fails immediately with `EmailValidationError` (`SXE9002`).

### 2.2 Attachment Limits & Zero-Copy Base64 Encoding

- **Options & defaults** (on `MailerOptions`):
  - `maxAttachments`: maximum attachments per email, default **`20`**;
  - `maxTotalAttachmentBytes`: combined byte ceiling across all attachments in an email, default **`25 * 1024 * 1024`** (**25 MiB**).
- **Supported input types**: `string` (`"utf8"` by default; strict validation & decoding when `encoding: "base64"`), `Uint8Array`, `ArrayBuffer`, `ArrayBufferView`, and `Blob`.
- **Isolated copy & automatic MIME inference**: normalization copies payloads into independent `Uint8Array` instances so later caller mutations cannot corrupt queued mail, and infers `contentType` from file extension when omitted (30+ common extensions including `pdf`, `csv`, `png`, `jpg`, `webp`, `zip`, `ics`, `docx`; falls back to `application/octet-stream`).
- **Zero-copy Base64 encoding**: `ResendEmailTransport` and `WebhookEmailTransport` encode slices directly with `Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")`, avoiding extra full-buffer copies for large attachments.

```ts
const mailer = createMailer({
  from: "no-reply@example.com",
  maxAttachments: 5,
  maxTotalAttachmentBytes: 10 * 1024 * 1024, // cap at 10 MiB
});
```

### 2.3 Staging Safety Redirect (`overrideTo`) & Default Headers (`headers`)

One of the costliest mistakes in staging or QA environments is accidentally firing real emails to production customers copied into a staging database. Configure `overrideTo` on `MailerOptions` to eliminate that class of incident at the infrastructure layer:

- **Replaces `to`**: forces every outbound email to deliver solely to `overrideTo` (single address or array);
- **Clears `cc` and `bcc`**: empties both lists so no side-channel copy leaks out;
- **Preserves original routing headers**: automatically adds `X-Sunx-Original-To` (plus `X-Sunx-Original-Cc` and `X-Sunx-Original-Bcc` when present) so QA engineers can inspect intended recipients;
- **Pair with default `headers`**: attach environment tags such as `X-Environment: staging` via `MailerOptions.headers` (overridable per template or per message).

```ts
const stagingMailer = createMailer({
  from: "no-reply@example.com",
  transport,
  overrideTo: ["qa-inbox@internal.example.com"],
  headers: {
    "X-Environment": "staging",
  },
});
```

:::tip Want a `[STAGING]` subject prefix in pre-prod?

`MailerOptions` intentionally avoids built-in subject rewriting so it never breaks strict subject assertions or email threading unexpectedly. If you want a staging subject prefix, apply it inside your template factory helper or a thin transport wrapper based on your environment config.

:::

---

## 3. Selective Exponential Retry & `AbortSignal` Cancellation

Provider rate limits (HTTP `429`), transient `5xx` hiccups, and network timeouts are routine — but **blind retries make outages worse** (retrying invalid addresses, `401` auth failures, or SMTP `550 User unknown` bounces wastes concurrency and triggers provider blocks).

### `EmailRetryOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `maxAttempts` | `number` | `1` (off by default) | Maximum total attempts including the initial call (positive integer) |
| `delayMs` | `number` | `200` | Base delay in ms before the first retry (non-negative integer) |
| `maxDelayMs` | `number` | `Math.max(5000, delayMs)` | Upper cap on backoff delay in ms (must be `>= delayMs`) |
| `jitter` | `boolean` | `true` | Applies random `[0.5x, 1.0x]` jitter to prevent thundering-herd retries |

After failed attempt `attempt`, the wait duration is computed as:

```ts
const exponential = Math.min(maxDelayMs, delayMs * 2 ** (attempt - 1));
const waitMs = jitter
  ? Math.round(exponential * (0.5 + Math.random() * 0.5))
  : exponential;
```

### Retryable and Non-Retryable Errors

`Mailer` retries **only when all three conditions hold**:

1. `attempt < maxAttempts`
2. The error is an `EmailTransportError` with **`error.retryable === true`** (built-in transports classify HTTP `408`/`429`/`5xx`, timeouts, network errors, SMTP `4xx`, and transient socket errors like `ETIMEDOUT`/`ECONNRESET`/`ECONNECTION` as retryable)
3. `message.signal?.aborted` is `false`

Everything else **fails immediately without retrying**:
- `EmailValidationError` (`SXE9002`), `EmailTemplateError` (`SXE9004`), `EmailClosedError` (`SXE9005`), `EmailCapabilityError` (`SXE9006`)
- Non-retryable HTTP `4xx` (other than `408`/`429`), permanent SMTP `5xx` bounces, or any error with `retryable: false`
- An already-aborted `AbortSignal`

### Cooperative Cancellation (`AbortSignal`) & Unref'd Timers

- Passing `signal: AbortSignal` (for example `AbortSignal.timeout(5_000)` or a queue's `job.signal`) aborts both in-flight HTTP/SMTP requests **and** any pending retry backoff sleep via `clock.sleep(waitMs, signal)`.
- In `sendBatch()`, distinct `AbortSignal`s across messages in a native batch are combined automatically so aborting any signal cancels the batch request.
- Every retry sleep and HTTP timeout timer calls `.unref?.()` so pending timers never prevent clean process exit.

---

## 4. Production Example: Pairing `@sunx/email` with `@sunx/queue` for Async Delivery, Retries & DLQ

Online HTTP handlers should never block waiting on upstream SMTP or third-party mail APIs. Instead, **enqueue the job in milliseconds and let `@sunx/queue` workers send through `Mailer` asynchronously**.

Equally important is **distinguishing permanent vs. transient errors inside the worker**:
- Transient `EmailTransportError` (`error.retryable === true`, e.g., `429` or `503`): rethrow so `@sunx/queue` handles durable exponential backoff across restarts.
- Permanent failures (`EmailValidationError`, `EmailTemplateError`, or `EmailTransportError` with `!error.retryable`): wrap in `UnrecoverableJobError` to skip futile retries and route straight to the **Dead-Letter Queue (DLQ)** for inspection or replay.

Save and run this end-to-end demo (`bun run demo-email-queue.ts`):

```ts
// demo-email-queue.ts — run with: bun run demo-email-queue.ts
import { createApp, defineModule, Injectable } from "@sunx/core";
import {
  EmailError,
  EmailModule,
  EmailTemplateError,
  EmailTransportError,
  EmailValidationError,
  escapeHtml,
  Mailer,
  MemoryEmailTransport,
} from "@sunx/email";
import {
  MemoryQueueDriver,
  Process,
  Processor,
  QueueManager,
  QueueModule,
  UnrecoverableJobError,
  type JobContext,
} from "@sunx/queue";

interface WelcomeMailJob {
  readonly userId: string;
  readonly to: string;
  readonly name: string;
}

@Injectable(QueueManager)
class WelcomeMailProducer {
  constructor(private readonly queues: QueueManager) {}

  enqueueWelcome(job: WelcomeMailJob) {
    return this.queues.queue<WelcomeMailJob>("emails").enqueue("welcome", job, {
      jobId: `welcome:${job.userId}`, // deduplicates duplicate enqueue calls
      maxAttempts: 5,
      backoff: { type: "exponential", delayMs: 2_000, maxDelayMs: 60_000, jitter: true },
    });
  }
}

@Injectable(Mailer)
@Processor("emails", { concurrency: 5, timeout: 15_000 })
class EmailQueueProcessor {
  constructor(private readonly mailer: Mailer) {}

  @Process("welcome")
  async handleWelcome(job: JobContext<WelcomeMailJob>): Promise<void> {
    try {
      await this.mailer.sendTemplate(
        "welcome",
        { name: job.data.name },
        {
          to: job.data.to,
          // Prevents duplicate emails if a worker crashes and the job is redelivered
          idempotencyKey: `welcome:${job.data.userId}`,
          // Cooperatively aborts in-flight HTTP/SMTP requests on timeout or shutdown
          signal: job.signal,
        },
      );
    } catch (error) {
      // Permanent failure: skip remaining retries and move straight to DLQ
      const isPermanent =
        error instanceof EmailValidationError ||
        error instanceof EmailTemplateError ||
        (error instanceof EmailTransportError && !error.retryable);

      if (isPermanent) {
        throw new UnrecoverableJobError(
          `Permanent email failure (${error instanceof EmailError ? error.code : "unknown"}): ${error.message}`,
          { cause: error },
        );
      }

      // Transient transport failure (retryable === true): let @sunx/queue back off and retry
      throw error;
    }
  }
}

const memoryMail = new MemoryEmailTransport();
const emailModule = EmailModule.forRoot({
  transport: memoryMail,
  ownsTransport: true,
  from: { name: "Sunx Team", address: "no-reply@example.com" },
  // Keep Mailer retries at 1 (or 2) when backed by @sunx/queue to avoid retry multiplication
  retry: { maxAttempts: 1 },
  templates: {
    welcome: (data: { readonly name: string }) => ({
      subject: `Welcome to Sunx, ${data.name}`,
      text: `Hi ${data.name}, welcome aboard!`,
      html: `<p>Hi <strong>${escapeHtml(data.name)}</strong>, welcome aboard!</p>`,
    }),
  },
});

const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  ownsDriver: true,
  processors: [EmailQueueProcessor],
});

const appModule = defineModule({
  name: "AsyncEmailApp",
  imports: [emailModule, queueModule],
  providers: [WelcomeMailProducer, EmailQueueProcessor],
  exports: [WelcomeMailProducer],
});

const app = createApp(appModule);

try {
  await app.init();
  await app.start();

  const producer = app.get(WelcomeMailProducer);
  const queues = app.get(QueueManager);

  // 1. Enqueue a valid welcome email
  await producer.enqueueWelcome({
    userId: "u_1001",
    to: "ada@example.com",
    name: "Ada",
  });

  // 2. Enqueue a broken recipient address (routes directly to DLQ without wasting 5 attempts)
  await producer.enqueueWelcome({
    userId: "u_bad",
    to: "not-a-valid-email",
    name: "Broken User",
  });

  // Wait for in-memory workers to drain
  await Bun.sleep(100);

  console.log("Delivered emails:", memoryMail.size);
  const dlq = await queues.queue<WelcomeMailJob>("emails").listDeadLetters({ limit: 10 });
  console.log("DLQ entries:", dlq.length, "first reason:", dlq[0]?.reason);

  // After fixing the root cause, replay a dead-lettered job back to the main queue:
  // await queues.queue("emails").replayDeadLetter(dlq[0]!.id);
} finally {
  await app.stop();
  await app.close();
}
```

:::warning Avoid Nested Retry Multiplication

When running `@sunx/email` inside `@sunx/queue` workers, keep `Mailer`'s own `retry.maxAttempts` at `1` (the default) or at most `2`, and delegate long-horizon backoff to [`@sunx/queue`](/en/infra/queue). Combining 5 queue attempts with 4 inner `Mailer` attempts multiplies every outage into 20 requests and ties up worker concurrency slots.

:::

---

## 5. Complete Error Code Reference (`EMAIL_ERROR_CODES`)

Branch on `error instanceof ...` or `error.code === EMAIL_ERROR_CODES.xxx` rather than matching error message strings. The `SXE9xxx` range is reserved for `@sunx/email` and remains stable across releases:

| Code | Error Class | Extra Properties | Typical Cause | Recommended Handling |
|---|---|---|---|---|
| `SXE9000` | `EmailError` | `code`, `cause?` | Base class for all `@sunx/email` errors | Catch-all guard for email subsystem failures |
| `SXE9001` | `EmailConfigurationError` | `code`, `cause?` | Invalid options, invalid default `from`/`replyTo`/`headers`/`overrideTo`, bad retry params, or missing optional peer `nodemailer` | Fix startup configuration or install peer dep; never retry |
| `SXE9002` | `EmailValidationError` | `code`, `cause?` | Invalid address, CRLF/NUL header injection, missing `from`/`to`/`subject`/body, bad Base64 attachment, or exceeding `maxAttachments`/`maxTotalAttachmentBytes` | Reject invalid user input; wrap in `UnrecoverableJobError` inside queues |
| `SXE9003` | `EmailTransportError` | `transport`, `retryable`, `statusCode?`, `cause?` | Underlying HTTP, SMTP, or custom transport failure, timeout, or caller abort | Retry only when `error.retryable === true`; alert or dead-letter when `false` |
| `SXE9004` | `EmailTemplateError` | `template`, `cause?` | Unregistered template name, renderer threw, non-object return value, or missing string `subject` | Fix template code or payload; never retry blindly |
| `SXE9005` | `EmailClosedError` | `code`, `cause?` | Calling `send()`, `sendBatch()`, `sendTemplate()`, `registerTemplate()`, or `verify()` after `close()` | Fix shutdown ordering so producers/workers stop before `Mailer` closes |
| `SXE9006` | `EmailCapabilityError` | `capability`, `transport`, `cause?` | Transport does not implement requested capability (e.g., calling `verify()` on `ResendEmailTransport` or `WebhookEmailTransport`) | Skip or catch `SXE9006` in startup probes when transport lacks a health check |

---

## Next Steps

- [Custom Transports, Hooks & Contracts](./custom-extensions) — Build a custom third-party HTTP transport (Postmark), a multi-channel failover wrapper, `onBeforeSend` / `EmailObserver` / `EmailClock` extensions, and verify compliance with `@sunx/email/testing`.
- Back to [Architecture & Quick Start](./)
