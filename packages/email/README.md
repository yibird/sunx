# @sunx/email

基于 `@sunx/core` 与 Bun 原生能力打造的统一、安全、可测试、**核心零第三方运行时依赖**的邮件发送基础设施。屏蔽测试/开发期内存与日志传输、现代 HTTP API（Resend、通用 Webhook）与传统 SMTP（可选 peer `nodemailer`）之间的差异，并提供头注入防护、附件安全限制、预发环境收件人安全重定向（`overrideTo`）、指数退避重试与旁路可观测性。

可运行示例见 [`examples/basic.ts`](./examples/basic.ts)：

```sh
bun --cwd packages/email example
```

## 快速开始

### 1. 在 `@sunx/core` 中接入（`EmailModule.forRoot`）

```ts
import { createApp, defineModule, Injectable } from "@sunx/core";
import { EmailModule, escapeHtml, Mailer, MemoryEmailTransport } from "@sunx/email";

@Injectable(Mailer)
class AccountNotifier {
  constructor(private readonly mailer: Mailer) {}

  async sendWelcome(email: string, name: string) {
    return this.mailer.sendTemplate("welcome", { name }, { to: email });
  }
}

const emailModule = EmailModule.forRoot({
  from: { name: "Sunx", address: "no-reply@example.com" },
  transport: new MemoryEmailTransport(),
  templates: {
    welcome: (data: { name: string }) => ({
      subject: `欢迎加入，${data.name}`,
      text: `你好 ${data.name}，欢迎使用 Sunx！`,
      html: `<p>你好 <strong>${escapeHtml(data.name)}</strong>，欢迎使用 Sunx！</p>`,
    }),
  },
});

const accountModule = defineModule({
  name: "Account",
  imports: [emailModule],
  providers: [AccountNotifier],
  exports: [AccountNotifier],
});

const app = createApp({ name: "App", imports: [accountModule, emailModule] });
await app.init();
await app.start();

const notifier = app.get(AccountNotifier);
await notifier.sendWelcome("ada@example.com", "Ada");

await app.close();
```

### 2. 异步配置（`EmailModule.forRootAsync`）

```ts
import { EmailModule } from "@sunx/email";
import { ResendEmailTransport } from "@sunx/email/resend";
import { AppConfig } from "./config.ts";

const emailModule = EmailModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    from: config.values.mail.from,
    transport: new ResendEmailTransport({
      apiKey: config.values.mail.resendApiKey,
      timeoutMs: 10_000,
    }),
    retry: { maxAttempts: 3, delayMs: 250, maxDelayMs: 2_000 },
  }),
});
```

### 3. 独立使用（不依赖 DI 容器）

```ts
import { createMailer, LogEmailTransport } from "@sunx/email";

const mailer = createMailer({
  from: "no-reply@example.com",
  transport: new LogEmailTransport(),
});

try {
  await mailer.send({
    to: "user@example.com",
    subject: "验证码",
    text: "您的验证码为 482910，5 分钟内有效。",
  });
} finally {
  await mailer.close();
}
```

## 内置与按需子路径传输层

根入口 `@sunx/email` 不引入任何第三方依赖，也不加载可选传输模块：

| 导入路径 | 传输类 | 依赖 | 典型用途 |
|---|---|---|---|
| `@sunx/email` | `MemoryEmailTransport` | 无 | 单元测试、集成测试（默认 `maxMessages: 1000` FIFO 淘汰，支持 `Infinity`；提供 `outbox`、`last()`、`findByRecipient()`、`clear()`） |
| `@sunx/email` | `LogEmailTransport` | 无 | 本地开发（通过 Core `Logger` 输出 `email.log.sent`，默认不打印正文） |
| `@sunx/email/resend` | `ResendEmailTransport` | 原生 `fetch` | Resend 生产发信（支持 `POST /emails`、100 封分片 `POST /emails/batch`、幂等键、Base64 附件） |
| `@sunx/email/webhook` | `WebhookEmailTransport` | 原生 `fetch` | 自建邮件网关、Mailpit、企业通知网关（支持 `sign(body)` 签名钩子与自定义头） |
| `@sunx/email/smtp` | `SmtpEmailTransport` | 可选 peer `nodemailer` | 传统 SMTP / 企业邮局（延迟动态导入 `nodemailer`，也支持注入 `transporter`/`createTransport` 离线测试） |
| `@sunx/email/testing` | `verifyEmailTransportContract` | 无 | 自定义传输器的统一契约验证套件 |

### Resend 与 Webhook 示例

```ts
import { ResendEmailTransport } from "@sunx/email/resend";
import { WebhookEmailTransport } from "@sunx/email/webhook";

const resend = new ResendEmailTransport({
  apiKey: process.env.RESEND_API_KEY!,
  timeoutMs: 10_000,
});

const webhook = new WebhookEmailTransport({
  url: "https://mail-gateway.internal/v1/send",
  headers: { "X-Service": "billing" },
  sign: async (body) => ({
    "X-Signature": new Bun.CryptoHasher("sha256", process.env.WEBHOOK_SECRET!)
      .update(body)
      .digest("hex"),
  }),
});
```

### SMTP（可选 `nodemailer`）示例

```sh
bun add nodemailer
```

```ts
import { createMailer } from "@sunx/email";
import { SmtpEmailTransport } from "@sunx/email/smtp";

const mailer = createMailer({
  from: "no-reply@example.com",
  transport: new SmtpEmailTransport({
    host: "smtp.example.com",
    port: 587,
    secure: false,
    pool: true,
    auth: { user: "apikey", pass: process.env.SMTP_PASS! },
  }),
  ownsTransport: true,
});
```

## 默认安全防线

1. **Email Header Injection 防护**：在进入传输层之前严格拒绝地址、显示名、主题、自定义邮件头、附件名、`contentType`、`cid`、标签与 `idempotencyKey` 中的 `\r`、`\n`、`\0`（以及结构化字段中的控制字符），命中立即抛出 `EmailValidationError`（`SXE9002`）。
2. **收件人与正文强校验**：必须具备发件人、至少一个合法 `to` 收件人、非空 `subject`，以及 `text` 或 `html` 至少其一。
3. **附件安全上限**：默认最多 `20` 个附件（`maxAttachments`）、单封总大小不超过 `25 MiB`（`maxTotalAttachmentBytes`）；省略 `contentType` 时根据文件扩展名自动推断。
4. **预发/测试环境收件人重定向（`overrideTo`）**：配置 `overrideTo: "qa-inbox@example.com"` 后，所有外发邮件强制替换 `to` 并清空 `cc`/`bcc`，原始收件人记录在 `X-Sunx-Original-To` / `X-Sunx-Original-Cc` / `X-Sunx-Original-Bcc` 头中，杜绝误发真实用户。

## 重试、取消与可观测性

- **精确重试**：仅当 `retry.maxAttempts > 1` 且传输层抛出 `EmailTransportError` 且 `retryable === true`（例如 HTTP 429/5xx、网络超时、SMTP 4xx）时执行指数退避（可选抖动 `jitter`）；校验错误、模板错误、HTTP 4xx、SMTP 5xx 与已中止的 `AbortSignal` 绝不重试。
- **旁路观测与链路透传**：支持 `observer` 与 `observers` 多观测器上报 `operation`、`transport`、`outcome`、`durationMs`、`recipientCount`、`messageCount` 与 `error`，不暴露收件人隐私地址；观测器与 `Logger` 的同步异常及异步拒绝均独立隔离。`onBeforeSend` 钩子可在发信前注入 `X-Request-Id`、`traceparent` 等关联头（异常隔离且执行 CRLF/NUL 校验）。
- **生命周期**：`Mailer` 实现 `onApplicationShutdown()`、`onModuleDestroy()`、`dispose()` 与 `[Symbol.asyncDispose]()`（支持 `await using`），`close()` 幂等且遵守传输器所有权（默认仅关闭自动创建的传输器，或显式 `ownsTransport: true` 时关闭外部传输器）。

## 与 `@sunx/queue` 组合实现异步削峰发信

`@sunx/email` 专注同步/可重试单次投递；需要持久化排队、异步削峰或跨进程失败重放时，可直接与 `@sunx/queue` 组合：

```ts
import { Injectable } from "@sunx/core";
import { Mailer } from "@sunx/email";
import { QueueManager } from "@sunx/queue";

interface WelcomeEmailJob {
  readonly to: string;
  readonly name: string;
}

@Injectable(Mailer, QueueManager)
class AsyncEmailService {
  constructor(
    private readonly mailer: Mailer,
    private readonly queues: QueueManager,
  ) {}

  enqueueWelcome(job: WelcomeEmailJob) {
    return this.queues.enqueue("emails", job, {
      attempts: 5,
      backoff: { type: "exponential", delayMs: 1_000 },
    });
  }

  async processWelcome(job: WelcomeEmailJob) {
    await this.mailer.sendTemplate(
      "welcome",
      { name: job.name },
      { to: job.to, idempotencyKey: `welcome:${job.to}` },
    );
  }
}
```

## 错误码（`EMAIL_ERROR_CODES`）

错误码段 `SXE9000`–`SXE9999` 归属 `@sunx/email`，调用方应按 `code` 或 `instanceof` 分支处理：

| 错误码 | 错误类 | 说明 |
|---|---|---|
| `SXE9000` | `EmailError` | 邮件模块错误基类 |
| `SXE9001` | `EmailConfigurationError` | 选项、默认地址、重试参数、传输配置或缺失可选 peer 依赖 |
| `SXE9002` | `EmailValidationError` | 地址非法、CRLF/NUL 头注入、缺少正文/收件人或附件超限 |
| `SXE9003` | `EmailTransportError` | 底层传输失败（暴露 `transport`、`retryable`、`statusCode` 与 `cause`） |
| `SXE9004` | `EmailTemplateError` | 模板未注册、渲染抛错或返回值非法（暴露 `template`） |
| `SXE9005` | `EmailClosedError` | 在已关闭的 `Mailer` 或传输器上执行操作 |
| `SXE9006` | `EmailCapabilityError` | 传输层不支持所请求的能力（例如未实现 `verify()`） |
