---
title: 模板与发送安全
---

# 模板与发送安全

把一封邮件发出去很容易，难的是在真实生产环境里**防范 XSS 与邮件头注入、杜绝预发环境误发真实客户、限制大附件内存开销，并让在线接口免受发信延迟阻塞**。本章聚焦 `@sunxjs/email` 的类型化模板体系、安全护栏与 `@sunxjs/queue` 异步削峰方案。

---

## 1. 类型化模板系统与 `escapeHtml()` 防 XSS

`@sunxjs/email` 不绑定任何重型模板引擎，而是把每个模板抽象为轻量的同步或异步渲染函数 `EmailTemplateRenderer<T>`：

```ts
export interface EmailTemplateOutput {
  readonly subject: string;
  readonly text?: string; // 与 html 至少提供其一
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type EmailTemplateRenderer<T = any> = (
  data: T,
) => EmailTemplateOutput | Promise<EmailTemplateOutput>;
```

### 注册、查询、覆盖与邮件头合并优先级

- **初始化注册**：在 `createMailer({ templates })` 或 `EmailModule.forRoot({ templates })` 中声明模板映射（`createMailer` 自动保留完整泛型推导）。
- **动态注册与查询**：通过 `mailer.registerTemplate<T>(name, renderer)` 注册或覆盖模板（返回 `this`），通过 `mailer.hasTemplate(name)` 判断是否已注册。
- **单封覆盖**：`mailer.sendTemplate(name, data, message)` 接收 `EmailTemplateMessage`，其中 `subject`、`text`、`html` 均可选，显式传入时会覆盖模板输出。
- **邮件头合并优先级**（大小写不敏感，后者覆盖前者）：
  `MailerOptions.headers` < `template.headers` < `message.headers` < `overrideTo` 原始路由头 < `onBeforeSend` 注入头。
- **统一错误隔离**：模板未注册、渲染函数抛错、返回值非对象或 `subject` 非字符串时，统一抛出 `EmailTemplateError`（携带 `error.template` 与 `cause`）。

### 使用 `escapeHtml()` 防范 HTML 注入

`@sunxjs/email` 导出 `escapeHtml(value)`（底层直接复用 Bun 原生 SIMD 加速的 `Bun.escapeHTML`，对 `&`、`<`、`>`、`"`、`'` 执行转义）。凡是拼接进 HTML 模板的用户输入（姓名、评论、订单备注、URL 参数）都应经过 `escapeHtml()` 处理。

### 完整示例：零依赖品牌 HTML 模板与 React Email 适配

保存为 `demo-templates.ts` 后执行 `bun run demo-templates.ts` 即可运行：

```ts
// demo-templates.ts — 运行命令：bun run demo-templates.ts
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
<html lang="zh-CN">
  <body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; color: #1f2937;">
    <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(params.preview)}</div>
    <main style="max-width:560px;margin:24px auto;padding:24px;border:1px solid #e5e7eb;border-radius:8px;">
      <h1 style="font-size:20px;margin:0 0 16px;">${escapeHtml(params.title)}</h1>
      ${params.bodyHtml}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0;" />
      <p style="font-size:12px;color:#6b7280;">此邮件由系统自动发送，请勿直接回复。</p>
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
  subject: "重置您的登录密码",
  text: `你好 ${data.userName}，请在 ${data.expiresMinutes} 分钟内访问：${data.resetUrl}`,
  html: renderBrandLayout({
    title: "重置您的登录密码",
    preview: `密码重置链接将在 ${data.expiresMinutes} 分钟后失效`,
    bodyHtml: [
      `<p>你好 <strong>${escapeHtml(data.userName)}</strong>，</p>`,
      `<p>请在 ${data.expiresMinutes} 分钟内点击下方按钮完成密码重置：</p>`,
      `<p><a href="${escapeHtml(data.resetUrl)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#fff;text-decoration:none;border-radius:6px;">立即重置密码</a></p>`,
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

// 运行期也可动态注册模板
mailer.registerTemplate<{ readonly code: string }>("login-otp", (data) => ({
  subject: `您的登录验证码：${data.code}`,
  text: `验证码为 ${data.code}，5 分钟内有效。`,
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

console.log("已注册 login-otp:", mailer.hasTemplate("login-otp"));
console.log("HTML 已安全转义:", memory.last()?.message.html?.includes("&lt;script&gt;"));
```

适配 **React Email**（`@react-email/render`）、MJML 或 Handlebars 同样只需要一个异步 `EmailTemplateRenderer<T>`：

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
    subject: `欢迎加入 Sunx，${data.userName}`,
    html,
    text,
    headers: { "X-Template-Engine": "react-email" },
  };
};
```

---

## 2. 内置发送安全护栏

在消息进入任何 `EmailTransport` 之前，`Mailer` 都会执行不可绕过的规范化与安全检查。

### 2.1 CRLF / NUL 邮件头注入防护

攻击者常向主题、显示名或自定义头注入 `\r\nBcc: attacker@evil.com` 实施邮件头注入。`@sunxjs/email` 在发信前强制扫描全部结构化字段，一旦命中即抛出 `EmailValidationError`：

| 检查范围 | 校验规则 |
|---|---|
| `from` / `to` / `cc` / `bcc` / `replyTo` | 校验邮箱本地部分、域名标签与 TLD；显示名与地址均禁止 `\r`/`\n`/`\0`，地址禁止一切 ASCII 控制字符 |
| `subject` | 去空白后不可为空，禁止 `\r`/`\n`/`\0` |
| 全部 `headers`（含默认、模板、消息与 `onBeforeSend` 注入头） | 头名须符合 RFC 5322 可打印字符集；头值禁止 `\r`/`\n`/`\0` |
| 附件 `filename` / `contentType` / `cid` | 禁止一切 ASCII 控制字符（`0x00`–`0x1F` 与 `0x7F`） |
| `tags` 与 `idempotencyKey` | `tag.name` 与 `idempotencyKey` 禁止控制字符；`tag.value` 禁止 `\r`/`\n`/`\0` |

### 2.2 预发 / 测试环境安全重定向（`overrideTo`）

将脱敏后的生产数据导入预发（Staging）或 QA 环境时，配置 `MailerOptions.overrideTo` 可从底层彻底封堵向真实客户误发邮件的风险：

- 强制把所有外发邮件的 `to` 替换为 `overrideTo`（单个地址或数组）；
- 自动清空 `cc` 与 `bcc`，绝不旁路泄露；
- 自动写入 `X-Sunx-Original-To`（以及原邮件存在时的 `X-Sunx-Original-Cc`、`X-Sunx-Original-Bcc`）保留原始目标收件人，便于 QA 核验。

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
  subject: "账单通知",
  text: "预发回归测试内容",
});

const sent = transport.last()!.message;
console.log(sent.to.map((a) => a.address)); // ["qa-inbox@internal.example.com"]
console.log(sent.cc); // []
console.log(sent.headers["X-Sunx-Original-To"]); // "real-customer@gmail.com"
console.log(sent.headers["X-Sunx-Original-Cc"]); // "vip@partner.com"
```

### 2.3 `onBeforeSend` 发送前头注入与安全重检

`MailerOptions.onBeforeSend` 在规范化完成后、发往底层传输器之前同步执行，接收冻结上下文 `{ headers, to, subject }`（其中 `headers` 为可变字典副本）：

- 写入或修改的邮件头会在发信前再次经过 RFC 5322 头名与 CRLF/NUL 安全校验；
- 若钩子自身抛出异常，会被 `Mailer` 隔离并记录 `warn` 日志，同时**回退为原始邮件头继续发信**；
- 推荐直接组合 [`@sunxjs/logger`](/ops/logger) 导出的 `emailTraceHook()` 自动传播 `traceparent` 与 `X-Request-Id`。

:::tip 需要按域名白名单拦截收件人或给预发主题加前缀？

`MailerOptions` 保持最小正交配置（内置 `overrideTo` 负责安全重定向，不含隐式主题改写或白名单拦截开关）。如果业务要求**严格拒绝非白名单域名**（而非重定向），只需编写一个几行代码的 `EmailTransport` 包装器，在 `send()` 中检查 `message.to` / `cc` / `bcc` 并在越界时抛出 `EmailValidationError` 即可。

:::

---

## 3. 生产集成：搭配 `@sunxjs/queue` 实现异步削峰与死信重放

在线接口不应同步阻塞在第三方邮件 API 或 SMTP 握手上。最佳实践是：**请求线程只负责入队，由 `@sunxjs/queue` 消费者调用 `Mailer` 异步发送**，并根据错误类型精准分流：

- `EmailTransportError` 且 `error.retryable === true`：原样抛出，交给队列做跨进程重启的长周期退避重试；
- `EmailValidationError`、`EmailTemplateError` 或 `retryable === false` 的 `EmailTransportError`：包装为 `UnrecoverableJobError` 跳过剩余重试，直接进入死信队列（DLQ）。

保存为 `demo-email-queue.ts` 后运行 `bun run demo-email-queue.ts`：

```ts
// demo-email-queue.ts — 运行命令：bun run demo-email-queue.ts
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
  from: { name: "Sunx 团队", address: "no-reply@example.com" },
  // 队列承担重试时，Mailer 保持 maxAttempts: 1 避免双层重试乘法放大
  retry: { maxAttempts: 1 },
  templates: {
    welcome: (data: { readonly name: string }) => ({
      subject: `欢迎加入 Sunx，${data.name}`,
      text: `你好 ${data.name}，欢迎使用 Sunx！`,
      html: `<p>你好 <strong>${escapeHtml(data.name)}</strong>，欢迎使用 Sunx！</p>`,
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

  console.log("成功投递封数:", memoryMail.size);
  const dlq = await queues.queue<WelcomeMailJob>("emails").listDeadLetters({ limit: 10 });
  console.log("死信队列条数:", dlq.length, "原因:", dlq[0]?.reason);
} finally {
  await app.stop();
  await app.close();
}
```

:::warning 避免双层重试乘法放大

在 [`@sunxjs/queue`](/infra/queue) 消费者中调用 `Mailer` 时，建议将 `MailerOptions.retry.maxAttempts` 保持为默认 `1`（最多 `2`），由队列统一执行长周期退避重试，避免 `队列重试 × Mailer 重试` 放大故障请求并长期占满 Worker 并发槽位。

:::

---

## 下一步

- [自定义传输器、观测与错误](/infra/email/custom-extensions) — 编写第三方 HTTP 传输器、主备故障转移包装器、零隐私观测器并查阅完整 7 类 `EmailError`。
- [契约测试](/infra/email/testing) — 使用 `@sunxjs/email/testing` 验收自定义传输器。
