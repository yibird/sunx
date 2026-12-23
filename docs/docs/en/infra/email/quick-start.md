---
title: Quick Start & Module Setup
---

# Quick Start & Module Setup

`@sunxjs/email` supports three wiring patterns: **synchronous DI setup via `EmailModule.forRoot()`**, **asynchronous DI factory setup via `EmailModule.forRootAsync()`**, and **standalone usage via `createMailer()`**. All three share the same eager configuration validator and immediately throw `EmailConfigurationError` on invalid options.

## Installation

```bash
bun add @sunxjs/core @sunxjs/email

# Optional peer dependency for the SMTP transport
# bun add nodemailer
```

---

## 1. 5-Minute Standalone Example (`createMailer`)

In CLI scripts, cron jobs, or unit tests, call `createMailer()` directly. When `transport` is omitted, `Mailer` automatically creates and owns a `MemoryEmailTransport`. Because `Mailer` implements `[Symbol.asyncDispose]()`, `await using` automatically invokes `close()` when leaving scope:

```ts
// quick-start.ts — run with: bun run quick-start.ts
import { createMailer, LogEmailTransport } from "@sunxjs/email";

await using mailer = createMailer({
  from: { name: "Sunx Team", address: "no-reply@example.com" },
  replyTo: "support@example.com",
  transport: new LogEmailTransport({ level: "info" }),
  ownsTransport: true,
});

const result = await mailer.send({
  to: "ada@example.com",
  subject: "Welcome to @sunxjs/email",
  text: "Your account is ready.",
  html: "<p>Your account is ready.</p>",
});

console.log("Email sent:", result);
```

:::tip Compile-Time Template Type Inference

Passing a `templates` map to `createMailer({ templates: { ... } })` infers the generic `Mailer<Templates>` type automatically, giving you compile-time autocomplete and payload type checking on `mailer.sendTemplate(name, data, message)`.

:::

---

## 2. Synchronous Module Setup: `EmailModule.forRoot()`

Use `EmailModule.forRoot()` when your email configuration is ready before startup:

- **Eagerly validates and normalizes** all options once when `forRoot()` is called;
- Automatically injects Core `LOGGER`, wrapped once via `packageLogger(logger, "email")` (and automatically attaches it to `LogEmailTransport` when no explicit transport logger was provided);
- Hooks into Core `onApplicationShutdown()` and `onModuleDestroy()` to drain in-flight sends and idempotently close owned transports on shutdown or startup rollback;
- Supports `global: true` (default `false`) to register as a controlled global module across your application.

```ts
// app-for-root.ts — run with: bun run app-for-root.ts
import { createApp, createLogger, defineModule, Injectable } from "@sunxjs/core";
import { EmailModule, escapeHtml, Mailer, MemoryEmailTransport } from "@sunxjs/email";

interface WelcomeData {
  readonly name: string;
}

@Injectable(Mailer)
class WelcomeService {
  constructor(private readonly mailer: Mailer) {}

  sendWelcome(to: string, name: string) {
    return this.mailer.sendTemplate("welcome", { name }, { to });
  }
}

const memory = new MemoryEmailTransport();

const emailModule = EmailModule.forRoot({
  global: false,
  transport: memory,
  ownsTransport: true,
  from: { name: "Sunx Team", address: "no-reply@example.com" },
  replyTo: "support@example.com",
  headers: { "X-App-Name": "sunx-demo" },
  templates: {
    welcome: (data: WelcomeData) => ({
      subject: `Welcome aboard, ${data.name}`,
      text: `Hi ${data.name}, welcome to Sunx!`,
      html: `<p>Hi <strong>${escapeHtml(data.name)}</strong>, welcome to Sunx!</p>`,
    }),
  },
});

const appModule = defineModule({
  name: "AppModule",
  imports: [emailModule],
  providers: [WelcomeService],
  exports: [WelcomeService],
});

const app = createApp(appModule, { logger: createLogger({ level: "info" }) });

try {
  await app.init();
  await app.start();

  const service = app.get(WelcomeService);
  const receipt = await service.sendWelcome("ada@example.com", "Ada");
  console.log("Delivered:", receipt.id, "Outbox size:", memory.size);
} finally {
  await app.stop();
  await app.close();
}
```

---

## 3. Async Factory Setup: `EmailModule.forRootAsync()`

Production applications typically resolve API keys, sender defaults, timeouts, and staging `overrideTo` values from a typed `AppConfig` or another async module. Wire those dependencies via `imports`, `inject`, and `useFactory`:

```ts
import { EmailModule, LogEmailTransport } from "@sunxjs/email";
import { ResendEmailTransport } from "@sunxjs/email/resend";
import { emailTraceHook } from "@sunxjs/logger";
import { AppConfig, configModule } from "./config.ts";

export const emailModule = EmailModule.forRootAsync({
  global: true,
  imports: [configModule],
  inject: [AppConfig],
  useFactory: (config: AppConfig) => {
    const { mail } = config.values;
    const isProd = Boolean(mail.resendApiKey);

    return {
      from: {
        name: "Sunx Notifications",
        address: mail.from,
      },
      replyTo: mail.replyTo,
      transport: isProd
        ? new ResendEmailTransport({ apiKey: mail.resendApiKey!, timeout: 10_000 })
        : new LogEmailTransport({ level: "info" }),
      ownsTransport: true,
      // Setting overrideTo in staging prevents accidental delivery to real customers
      overrideTo: mail.overrideTo,
      retry: { maxAttempts: 3, delay: 250, maxDelay: 2_000, jitter: true },
      onBeforeSend: emailTraceHook(),
    };
  },
});
```

---

## 4. `MailerOptions` & `EmailModuleOptions` Complete Reference

`EmailModule.forRoot()` accepts `EmailModuleOptions` (`MailerOptions & { global?: boolean }`), while `EmailModule.forRootAsync()` accepts `EmailModuleAsyncOptions` (`imports`, `inject`, `useFactory`, `global`).

| Option | Type | Default | Description |
|---|---|---|---|
| `transport` | `EmailTransport` | Auto-created `MemoryEmailTransport` | Underlying email delivery transport |
| `ownsTransport` | `boolean` | `true` when `transport` is omitted; `false` when passed externally | Whether `Mailer.close()` invokes `transport.close()` |
| `from` | `EmailAddressInput` | `undefined` | Default sender address used when a message omits `from` |
| `replyTo` | `EmailAddressInput \| readonly EmailAddressInput[]` | `undefined` | Default reply-to address(es) used when a message omits `replyTo` |
| `headers` | `Readonly<Record<string, string>>` | `{}` | Default custom headers (case-insensitive merge; per-message wins) |
| `overrideTo` | `EmailAddressInput \| readonly EmailAddressInput[]` | `undefined` | Staging safety redirect: replaces `to`, clears `cc`/`bcc`, preserves `X-Sunx-Original-*` headers |
| `templates` | `Templates extends EmailTemplateMap` | `{}` | Initial named template renderer map |
| `maxAttachments` | `number` | `20` | Maximum attachments allowed per message (positive integer) |
| `maxTotalAttachmentBytes` | `number` | `25 * 1024 * 1024` (25 MiB) | Combined byte limit across all attachments in a message (positive integer) |
| `retry` | `EmailRetryOptions` | `{ maxAttempts: 1, delay: 200, maxDelay: 5000, jitter: true }` | Exponential backoff config (milliseconds) for retryable `EmailTransportError` |
| `batchConcurrency` | `number` | `5` | Bounded worker concurrency when a transport omits native `sendBatch()` |
| `observer` | `EmailObserver` | `undefined` | Single zero-PII side-channel observer (errors isolated) |
| `observers` | `readonly EmailObserver[]` | `[]` | Additional observers merged with `observer` (each isolated independently) |
| `onBeforeSend` | `EmailBeforeSendHook` | `undefined` | Synchronous pre-send hook to inject headers (errors isolated, rolls back headers) |
| `logger` | `Logger` | Core `LOGGER` in DI; silent in standalone mode | Logger instance wrapped once via `packageLogger(logger, "email")` |
| `clock` | `EmailClock` | System clock (`Date.now` / `performance.now` / `setTimeout`) | Clock & sleep abstraction for deterministic sub-millisecond tests |
| `global` (module only) | `boolean` | `false` | Available on `EmailModule.forRoot()` / `forRootAsync()` to register globally |

---

## 5. Resource Ownership & Graceful Shutdown

`@sunxjs/email` makes resource ownership explicit at every layer so shared pools are never closed unexpectedly and owned pools never leak:

1. **In-flight draining**: when `mailer.close()` (or Core `onApplicationShutdown` / `onModuleDestroy`) is triggered, `Mailer` immediately marks itself closed (new calls throw `EmailClosedError`), awaits all in-flight `send()` / `sendBatch()` / `sendTemplate()` promises via `Promise.allSettled`, and only then closes the owned transport.
2. **Explicit `ownsTransport`**:
   - Omitting `transport` auto-creates an owned `MemoryEmailTransport` (`ownsTransport: true`);
   - Passing an external instance (such as `new SmtpEmailTransport({ host, pool: true })`) defaults `ownsTransport` to `false`. Set **`ownsTransport: true`** if you want `Mailer` and Core shutdown hooks to close your SMTP pool automatically.
3. **Idempotent closing**: concurrent or repeated calls to `mailer.close()` share the same closing promise and never double-close the underlying transport.

---

## Next Steps

- [Mailer API & Sending Messages](/en/infra/email/mailer-and-messages) — Explore `send()`, `sendBatch()`, attachments & inline `cid:` images, retries, and `AbortSignal`.
- [Built-in Transports](/en/infra/email/transports) — Compare all 5 built-in transports with full configuration tables and examples.
