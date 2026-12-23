---
title: Templates & Delivery Safety
---

# Templates & Delivery Safety

Sending a single email is easy; keeping email delivery **safe from XSS and header injection, incapable of emailing real customers from staging, bounded against huge attachments, and decoupled from API request latency** is what production demands. This chapter covers typed templates, built-in delivery safety guardrails, and async offloading with `@sunxjs/queue`.

---

## 1. Typed Template Registry & `escapeHtml()` XSS Defense

`@sunxjs/email` never locks you into a heavy template engine. Each template is a lightweight sync or async function matching `EmailTemplateRenderer<T>`:

```ts
export interface EmailTemplateOutput {
  readonly subject: string;
  readonly text?: string; // at least one of text or html required
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type EmailTemplateRenderer<T = any> = (
  data: T,
) => EmailTemplateOutput | Promise<EmailTemplateOutput>;
```

### Registration, Lookup, Overrides & Header Precedence

- **Initial registration**: pass `templates` to `createMailer({ templates })` (which preserves full generic inference) or `EmailModule.forRoot({ templates })`.
- **Runtime registration & lookup**: call `mailer.registerTemplate<T>(name, renderer)` (returns `this`) and check existence via `mailer.hasTemplate(name)`.
- **Per-message overrides**: `mailer.sendTemplate(name, data, message)` accepts `EmailTemplateMessage`, where `subject`, `text`, and `html` are optional and override the rendered template output when provided.
- **Header merge precedence** (case-insensitive, later wins):
  `MailerOptions.headers` < `template.headers` < `message.headers` < `overrideTo` audit headers < `onBeforeSend` headers.
- **Error isolation**: unregistered template names, thrown renderer errors, non-object returns, or non-string `subject` values are wrapped as `EmailTemplateError` (with `error.template` and `cause`).

### Preventing HTML Injection with `escapeHtml()`

`@sunxjs/email` exports `escapeHtml(value)` — backed by Bun's native SIMD-accelerated `Bun.escapeHTML` — escaping `&`, `<`, `>`, `"`, and `'`. Always pass user-controlled values (display names, comments, order notes, URLs) through `escapeHtml()` when interpolating into HTML templates.

### Complete Example: Zero-Dependency Branded Layout & React Email Adapter

Save as `demo-templates.ts` and run `bun run demo-templates.ts`:

```ts
// demo-templates.ts — run with: bun run demo-templates.ts
import {
  createMailer,
  escapeHtml,
  MemoryEmailTransport,
  type EmailTemplateRenderer,
} from "@sunxjs/email";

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
      `<p>Click below within ${data.expiresMinutes} minutes to reset your password:</p>`,
      `<p><a href="${escapeHtml(data.resetUrl)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#fff;text-decoration:none;border-radius:6px;">Reset Password</a></p>`,
    ].join(""),
  }),
  headers: { "X-Template-Category": "security" },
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

// Register additional templates dynamically at runtime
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
    headers: { "X-Flow": "self-service" },
  },
);

console.log("Has login-otp:", mailer.hasTemplate("login-otp"));
console.log("HTML escaped safely:", memory.last()?.message.html?.includes("&lt;script&gt;"));
```

Adapting **React Email** (`@react-email/render`), MJML, or Handlebars takes just an async `EmailTemplateRenderer<T>`:

```ts
import { render } from "@react-email/render";
import type { EmailTemplateRenderer } from "@sunxjs/email";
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
```

---

## 2. Built-In Delivery Safety Guardrails

Before any message reaches an `EmailTransport`, `Mailer` enforces non-bypassable normalization and security checks.

### 2.1 CRLF / NUL Header-Injection Defense

Attackers routinely inject `\r\nBcc: attacker@evil.com` into subjects, display names, or headers. `@sunxjs/email` scans every structured field and immediately throws `EmailValidationError` on violations:

| Checked Field | Validation Rule |
|---|---|
| `from` / `to` / `cc` / `bcc` / `replyTo` | Validates local part, domain labels, and TLD; display names reject `\r`/`\n`/`\0`, addresses reject all ASCII control characters |
| `subject` | Non-empty after trim; rejects `\r`, `\n`, `\0` |
| All `headers` (default, template, message & `onBeforeSend`) | RFC 5322 printable header-name charset; values reject `\r`, `\n`, `\0` |
| Attachment `filename` / `contentType` / `cid` | Rejects all ASCII control characters (`0x00`–`0x1F` and `0x7F`) |
| `tags` & `idempotencyKey` | `tag.name` and `idempotencyKey` reject control characters; `tag.value` rejects `\r`/`\n`/`\0` |

### 2.2 Staging / QA Safety Redirect (`overrideTo`)

When staging or QA environments run against scrubbed production snapshots, configure `MailerOptions.overrideTo` to eliminate accidental emails to real users at the infrastructure layer:

- Replaces every outbound message's `to` list with `overrideTo` (single address or array);
- Clears `cc` and `bcc` to empty arrays so nothing leaks out-of-band;
- Automatically writes `X-Sunx-Original-To` (plus `X-Sunx-Original-Cc` and `X-Sunx-Original-Bcc` when present) so QA engineers can verify intended routing.

```ts
import { createMailer, MemoryEmailTransport } from "@sunxjs/email";

const transport = new MemoryEmailTransport();
const stagingMailer = createMailer({
  from: "no-reply@example.com",
  transport,
  overrideTo: ["qa-inbox@internal.example.com"],
  headers: { "X-Environment": "staging" },
});

await stagingMailer.send({
  to: "real-customer@gmail.com",
  cc: ["vip@partner.com"],
  subject: "Invoice Ready",
  text: "Staging regression test body",
});

const sent = transport.last()!.message;
console.log(sent.to.map((a) => a.address)); // ["qa-inbox@internal.example.com"]
console.log(sent.cc); // []
console.log(sent.headers["X-Sunx-Original-To"]); // "real-customer@gmail.com"
console.log(sent.headers["X-Sunx-Original-Cc"]); // "vip@partner.com"
```

### 2.3 `onBeforeSend` Pre-Send Hook & Re-Validation

`MailerOptions.onBeforeSend` executes synchronously after normalization and right before transport delivery, receiving a frozen context `{ headers, to, subject }` with a mutable copy of `headers`:

- Any headers added or modified are re-validated against RFC 5322 header names and CRLF/NUL injection before sending;
- If the hook throws, `Mailer` logs a `warn` event, isolates the exception, and **rolls back to the original headers** so delivery proceeds;
- Composes directly with `emailTraceHook()` from [`@sunxjs/logger`](/en/ops/logger) to propagate `traceparent` and `X-Request-Id`.

:::tip Need Strict Recipient Domain Allowlisting or a `[STAGING]` Subject Prefix?

`MailerOptions` intentionally stays minimal and orthogonal (`overrideTo` handles staging redirects without mutating subjects or adding hidden blocklists). If your policy requires **hard-blocking non-allowlisted domains** rather than redirecting, wrap your transport in a tiny `EmailTransport` decorator that inspects `message.to` / `cc` / `bcc` in `send()` and throws `EmailValidationError` for disallowed domains.

:::

---

## 3. Production Integration: Async Delivery & DLQ with `@sunxjs/queue`

Never block HTTP handlers waiting on third-party mail APIs or SMTP handshakes. **Enqueue jobs in milliseconds and let `@sunxjs/queue` workers send via `Mailer` asynchronously**, branching cleanly on error recoverability:

- Retryable `EmailTransportError` (`error.retryable === true`): rethrow so `@sunxjs/queue` performs durable exponential backoff across restarts;
- Permanent failures (`EmailValidationError`, `EmailTemplateError`, or `EmailTransportError` with `!error.retryable`): wrap in `UnrecoverableJobError` to skip futile retries and route straight to the Dead-Letter Queue (DLQ).

Save as `demo-email-queue.ts` and run `bun run demo-email-queue.ts`:

```ts
// demo-email-queue.ts — run with: bun run demo-email-queue.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  EmailError,
  EmailModule,
  EmailTemplateError,
  EmailTransportError,
  EmailValidationError,
  escapeHtml,
  Mailer,
  MemoryEmailTransport,
} from "@sunxjs/email";
import {
  MemoryQueueDriver,
  Process,
  Processor,
  QueueManager,
  QueueModule,
  UnrecoverableJobError,
  type JobContext,
} from "@sunxjs/queue";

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
      jobId: `welcome:${job.userId}`,
      maxAttempts: 5,
      backoff: { type: "exponential", delay: 2_000, maxDelay: 60_000, jitter: true },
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
          idempotencyKey: `welcome:${job.data.userId}`,
          signal: job.signal,
        },
      );
    } catch (error) {
      const isPermanent =
        error instanceof EmailValidationError ||
        error instanceof EmailTemplateError ||
        (error instanceof EmailTransportError && !error.retryable);

      if (isPermanent) {
        throw new UnrecoverableJobError(
          `Permanent email failure (${error instanceof EmailError ? error.name : "unknown"}): ${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
  }
}

const memoryMail = new MemoryEmailTransport();
const emailModule = EmailModule.forRoot({
  transport: memoryMail,
  ownsTransport: true,
  from: { name: "Sunx Team", address: "no-reply@example.com" },
  // Keep Mailer maxAttempts at 1 when @sunxjs/queue owns retries to avoid retry multiplication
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

const app = createApp(
  defineModule({
    name: "AsyncEmailApp",
    imports: [emailModule, queueModule],
    providers: [WelcomeMailProducer, EmailQueueProcessor],
    exports: [WelcomeMailProducer],
  }),
);

try {
  await app.init();
  await app.start();

  const producer = app.get(WelcomeMailProducer);
  const queues = app.get(QueueManager);

  await producer.enqueueWelcome({ userId: "u_1001", to: "ada@example.com", name: "Ada" });
  await producer.enqueueWelcome({ userId: "u_bad", to: "not-an-email", name: "Broken" });

  await Bun.sleep(100);

  console.log("Delivered emails:", memoryMail.size);
  const dlq = await queues.queue<WelcomeMailJob>("emails").listDeadLetters({ limit: 10 });
  console.log("DLQ entries:", dlq.length, "reason:", dlq[0]?.reason);
} finally {
  await app.stop();
  await app.close();
}
```

:::warning Avoid Nested Retry Multiplication

When calling `Mailer` inside [`@sunxjs/queue`](/en/infra/queue) workers, keep `MailerOptions.retry.maxAttempts` at `1` (default) or at most `2` and let the queue own long-horizon backoff. Combining 5 queue attempts with 4 inner `Mailer` attempts multiplies every failure into 20 calls and saturates worker concurrency.

:::

---

## Next Steps

- [Custom Transports, Observability & Errors](/en/infra/email/custom-extensions) — Build third-party HTTP transports, failover wrappers, zero-PII observers, and inspect all 7 `EmailError` classes.
- [Contract Testing](/en/infra/email/testing) — Verify custom transports with `@sunxjs/email/testing`.
