---
title: 模板系统、安全防护与异步削峰
---

# 模板系统、安全防护与异步削峰

把一封邮件发出去很简单，难的是在真实生产环境里**不出安全事故、不误发给真实客户、不被大附件打爆内存、不拖慢在线接口响应**。这一章聚焦 `@sunx/email` 的四大生产级防线：类型化模板与 XSS 防护、内置安全护栏、精准指数退避重试，以及与 `@sunx/queue` 联动的异步削峰发信。

---

## 1. 类型化模板系统与 XSS 防护

`@sunx/email` 不绑定任何重型模板引擎，而是把模板抽象为一个极简的同步或异步渲染函数 `EmailTemplateRenderer<T>`：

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

### 注册、查询与覆盖优先级

- **初始化注册**：在 `createMailer({ templates })` 或 `EmailModule.forRoot({ templates })` 中一次性传入命名模板映射。
- **动态注册与查询**：运行期通过 `mailer.registerTemplate<T>(name, renderer)` 注册或覆盖模板（链式返回 `this`），通过 `mailer.hasTemplate(name)` 检查是否已注册。
- **渲染并发送**：调用 `mailer.sendTemplate(name, data, message)` 时，`message` 中的 `subject`、`text`、`html` 均可选；若显式传入则会覆盖模板输出。
- **邮件头合并优先级**（大小写不敏感，后者覆盖前者）：
  `MailerOptions.headers` < `template.headers` < `message.headers` < `overrideTo` 审计头 < `onBeforeSend` 注入头。
- **错误隔离**：模板未注册、渲染函数抛错、返回值不是对象或 `subject` 不是字符串时，都会统一包装为 `EmailTemplateError`（`SXE9004`，并携带 `error.template` 方便定位）。

### 使用 `escapeHtml()` 防范 HTML 注入 / XSS

手写模板字符串拼接 HTML 时，只要任何用户输入（用户名、评论、订单备注、链接参数）未做转义，就会引入 HTML 注入或钓鱼链接风险。`@sunx/email` 内置导出了 `escapeHtml(value)`（底层直接复用 Bun 原生 SIMD 加速的 `Bun.escapeHTML`，对 `&`、`<`、`>`、`"`、`'` 执行转义）。

### 完整 Demo：可复用 HTML 布局模板 + 适配 React Email

下面的代码展示了两种常见实战方式：第一段是**零依赖可复用品牌布局模板**（可直接运行），第二段展示如何用十几行适配器无缝接入 **React Email**（同样适用于 MJML 或 Handlebars）：

```ts
// demo-templates.ts — 运行命令：bun run demo-templates.ts
import {
  createMailer,
  escapeHtml,
  MemoryEmailTransport,
  type EmailTemplateRenderer,
} from "@sunx/email";

// 1. 通用品牌 HTML 布局壳（零外部依赖，所有动态插值均经过 escapeHtml）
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

// 也可以在运行期动态注册模板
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
    // 可按需覆盖模板主题或附加业务头
    headers: { "X-Flow": "self-service" },
  },
);

console.log("已注册 login-otp:", mailer.hasTemplate("login-otp"));
console.log("HTML 已安全转义:", memory.last()?.message.html?.includes("&lt;script&gt;"));
```

如果你在项目中使用 **React Email**（`@react-email/render`），利用异步 `EmailTemplateRenderer<T>` 即可直接桥接，同时产出 HTML 与纯文本双正文：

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
    subject: `欢迎加入 Sunx，${data.userName}`,
    html,
    text,
    headers: { "X-Template-Engine": "react-email" },
  };
};

// 挂载方式与手写模板完全一致：
// mailer.registerTemplate("welcome", reactWelcomeTemplate);
```

---

## 2. 内置安全与可靠性护栏

在任何消息触达 `EmailTransport` 之前，`Mailer` 都会统一执行不可绕过的规范化与安全检查。

### 2.1 严格 CRLF / NUL 邮件头注入防护（`SXE9002`）

攻击者常通过表单传入包含 `\r\nBcc: victim@evil.com` 的主题、显示名或自定义头来实施 **Email Header Injection**。`@sunx/email` 对所有结构化字段强制执行注入扫描：

- 发件人 / 收件人地址与显示名：`from`、`to`、`cc`、`bcc`、`replyTo`（支持纯邮箱、`"显示名 <addr>"`、`{ name?, address }`，校验本地部分、域名标签与 TLD）
- 邮件主题：`subject`（非空，禁止 `\r`、`\n`、`\0`）
- 邮件头：默认 `headers`、模板 `headers`、单封消息 `headers` 以及 `onBeforeSend` 动态写入的头（严格校验符合 RFC 5322 的头名字符集，值禁止 `\r`、`\n`、`\0`）
- 附件元数据：`filename`、`contentType`、`cid`（禁止一切 ASCII 控制字符）
- 业务标签 `tags`（`name` 禁止控制字符，`value` 禁止 `\r`/`\n`/`\0`）与幂等键 `idempotencyKey`（禁止控制字符）

一旦命中非法字符，或缺少发件人、缺少至少一个 `to` 收件人、主题为空、`text` 与 `html` 均未提供，立即在发信前抛出 `EmailValidationError`（`SXE9002`）。

### 2.2 附件数量、总字节上限与零拷贝 Base64

- **配置项与默认值**（位于 `MailerOptions`）：
  - `maxAttachments`：单封邮件最大附件个数，默认 **`20`**；
  - `maxTotalAttachmentBytes`：单封邮件所有附件合计最大字节数，默认 **`25 * 1024 * 1024`**（**25 MiB**）。
- **支持的输入形态**：`string`（默认 `"utf8"`；设为 `encoding: "base64"` 时严格校验并解码）、`Uint8Array`、`ArrayBuffer`、`ArrayBufferView`、`Blob`。
- **隔离拷贝与 MIME 自动推断**：规范化阶段将所有附件复制为独立的 `Uint8Array`，彻底隔离调用方后续对原 Buffer 的修改；省略 `contentType` 时按文件扩展名自动推断常见 MIME（涵盖 `pdf`/`csv`/`png`/`jpg`/`webp`/`zip`/`ics`/`docx` 等 30+ 扩展名，未知扩展名回退 `application/octet-stream`）。
- **零拷贝 Base64 编码**：`ResendEmailTransport` 与 `WebhookEmailTransport` 序列化附件时直接基于底层 `Uint8Array` 切片调用 `Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")`，避免对大附件造成二次整块内存拷贝。

```ts
const mailer = createMailer({
  from: "no-reply@example.com",
  maxAttachments: 5,
  maxTotalAttachmentBytes: 10 * 1024 * 1024, // 严格限制为 10 MiB
});
```

### 2.3 预发 / 测试环境安全重定向（`overrideTo`）与默认头（`headers`）

将生产数据脱敏同步到预发（Staging）或 QA 环境时，最危险的事故就是定时任务或回归测试误把真实邮件发给线上客户。在 `MailerOptions` 中配置 `overrideTo` 即可从底层彻底封堵这类风险：

- **强制覆盖主收件人**：将所有外发邮件的 `to` 强制替换为 `overrideTo`（支持单个地址或地址数组）；
- **自动清空抄送与密送**：将 `cc` 和 `bcc` 清空为空数组，绝不旁路泄露；
- **完整保留原始路由头**：自动写入 `X-Sunx-Original-To`（若原邮件存在抄送/密送，同时写入 `X-Sunx-Original-Cc` 与 `X-Sunx-Original-Bcc`），方便 QA 直接核对原始目标收件人；
- **搭配默认 `headers` 标记环境**：通过 `MailerOptions.headers` 为该环境所有邮件统一附加如 `X-Environment: staging` 等默认头（可按需被模板或单封消息覆盖）。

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

:::tip 需要在预发环境给主题加 `[STAGING]` 前缀？

`MailerOptions` 刻意保持精简，不内置主题字符串改写开关（避免意外破坏依赖精确主题匹配的测试断言或邮件线程聚合）。如果业务确实需要在预发环境追加主题前缀，直接在你的模板工厂（例如上面 `renderBrandLayout` 旁的统一封装）或自定义包装传输器里按 `env` 拼接即可。

:::

---

## 3. 精准指数退避重试与 `AbortSignal` 取消

网络抖动、邮件服务商限流（HTTP `429`）或上游 5xx 瞬间抖动都很常见，但**盲目重试只会雪上加霜**（例如对地址格式错误、鉴权失败 `401` 或 SMTP `550 User unknown` 重试毫无意义）。

### `EmailRetryOptions` 配置项

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxAttempts` | `number` | `1`（默认不重试） | 最大尝试次数（含首次调用），必须为正整数 |
| `delayMs` | `number` | `200` | 首次重试基础退避延迟（毫秒），非负整数 |
| `maxDelayMs` | `number` | `Math.max(5000, delayMs)` | 单次退避延迟上限（毫秒），须 `>= delayMs` |
| `jitter` | `boolean` | `true` | 是否叠加 `[0.5x, 1.0x]` 随机抖动，防止多实例并发重试引发惊群 |

第 `attempt` 次失败后的退避计算公式为：

```ts
const exponential = Math.min(maxDelayMs, delayMs * 2 ** (attempt - 1));
const waitMs = jitter
  ? Math.round(exponential * (0.5 + Math.random() * 0.5))
  : exponential;
```

### 什么会重试？什么绝不重试？

`Mailer` **仅在同时满足以下全部条件时**才触发重试：

1. `attempt < maxAttempts`
2. 抛出的错误是 `EmailTransportError` 且 **`error.retryable === true`**（内置传输器已自动标注：HTTP `408` / `429` / `5xx`、请求超时、网络异常，以及 SMTP `4xx` 与 `ETIMEDOUT`/`ECONNRESET`/`ECONNECTION` 等临时连接错误）
3. `message.signal?.aborted` 为 `false`

以下情况**立刻快速失败，绝不重试**：
- `EmailValidationError`（`SXE9002`）、`EmailTemplateError`（`SXE9004`）、`EmailClosedError`（`SXE9005`）、`EmailCapabilityError`（`SXE9006`）
- HTTP `4xx`（`408`/`429` 除外）、SMTP `5xx` 永久退信，或其他任何 `retryable: false` 的传输错误
- 调用方已中止的 `AbortSignal`

### 协作取消（`AbortSignal`）与不阻塞退出的定时器

- 在 `send()` 或 `sendTemplate()` 中传入 `signal: AbortSignal`（例如 `AbortSignal.timeout(5_000)` 或队列的 `job.signal`），既可以中止正在进行的 HTTP / SMTP 请求，也能**立即打断重试退避等待**，避免停机或任务超时后仍在后台空等。
- 在 `sendBatch()` 中，若多封消息携带不同的 `AbortSignal`，原生批量调用会自动合并监听这些信号，任一触发中止即取消本次批量请求。
- 内部所有退避等待定时器与 HTTP 超时定时器都会调用 `.unref?.()`，不会拖住进程优雅退出。

---

## 4. 生产实战：搭配 `@sunx/queue` 实现异步削峰、重试与死信重放

在线 HTTP 接口不应该让用户干等第三方邮件 API 或 SMTP 握手。推荐做法是：**接口层只负责把发信任务入队（毫秒级返回），由 `@sunx/queue` 消费者调用 `Mailer` 异步发送**。

更关键的一点是**精准区分“临时故障”与“永久故障”**：
- 面对 `EmailTransportError` 且 `error.retryable === true`（如 429 限流、503 抖动），直接原样抛给队列，让 `@sunx/queue` 按指数退避跨重启重试；
- 面对 `EmailValidationError`、`EmailTemplateError` 或 `retryable === false` 的 `EmailTransportError`（如收件人域名非法、模板缺失、永久退信），包装为 `UnrecoverableJobError` 抛出，跳过无意义的队列重试、**直接送入死信队列（DLQ）**等待人工排查或修复后重放。

下面的完整 Demo 可以直接运行（`bun run demo-email-queue.ts`）：

```ts
// demo-email-queue.ts — 运行命令：bun run demo-email-queue.ts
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
      jobId: `welcome:${job.userId}`, // 防重复入队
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
          // 透传幂等键，即使 Worker 崩溃后任务被重投，也不会给用户重复发信
          idempotencyKey: `welcome:${job.data.userId}`,
          // 队列超时或应用优雅停机时，协作中止在途 HTTP/SMTP 请求
          signal: job.signal,
        },
      );
    } catch (error) {
      // 永久性错误：跳过剩余重试，直接进入 DLQ 便于人工诊断与修复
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

      // 临时性传输故障（retryable === true）：交给 @sunx/queue 做长周期退避重试
      throw error;
    }
  }
}

const memoryMail = new MemoryEmailTransport();
const emailModule = EmailModule.forRoot({
  transport: memoryMail,
  ownsTransport: true,
  from: { name: "Sunx 团队", address: "no-reply@example.com" },
  // 已由队列承担长周期重试时，Mailer 层保持 maxAttempts: 1（或 2）避免重试叠加放大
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

  // 1. 正常邮件入队并异步投递
  await producer.enqueueWelcome({
    userId: "u_1001",
    to: "ada@example.com",
    name: "Ada",
  });

  // 2. 模拟一条非法收件人地址的任务（立即进入死信队列，不浪费 5 次重试）
  await producer.enqueueWelcome({
    userId: "u_bad",
    to: "not-a-valid-email",
    name: "Broken User",
  });

  // 等待内存队列消费完成
  await Bun.sleep(100);

  console.log("成功投递封数:", memoryMail.size);
  const dlq = await queues.queue<WelcomeMailJob>("emails").listDeadLetters({ limit: 10 });
  console.log("死信队列条数:", dlq.length, "首条原因:", dlq[0]?.reason);

  // 排查并修复问题后，可按死信 ID 重新投递回主队列：
  // await queues.queue("emails").replayDeadLetter(dlq[0]!.id);
} finally {
  await app.stop();
  await app.close();
}
```

:::warning 避免双层重试乘法放大

当 `@sunx/email` 运行在 `@sunx/queue` 消费者内部时，建议将 `Mailer` 自身的 `retry.maxAttempts` 设为 `1`（默认）或最多 `2`，把长周期指数退避统一交给 [`@sunx/queue`](/infra/queue) 管理。否则若队列重试 5 次、Mailer 内部又重试 4 次，单条故障任务会被放大为 20 次请求并长时间占用 Worker 并发槽位。

:::

---

## 5. 完整错误码一览（`EMAIL_ERROR_CODES`）

调用方应优先使用 `error instanceof ...` 或 `error.code === EMAIL_ERROR_CODES.xxx` 做分支判断，不要解析错误消息文本。`SXE9xxx` 段由 `@sunx/email` 独占且发布后保持稳定：

| 错误码 | 错误类 | 附加属性 | 典型触发场景 | 建议处理策略 |
|---|---|---|---|---|
| `SXE9000` | `EmailError` | `code`、`cause?` | 邮件模块所有错误的基类 | 兜底捕获所有 `@sunx/email` 错误 |
| `SXE9001` | `EmailConfigurationError` | `code`、`cause?` | 配置选项非法、默认 `from`/`replyTo`/`headers`/`overrideTo` 格式非法、重试参数非法、或使用 SMTP 时未安装可选 peer `nodemailer` | 启动期即修复配置或安装依赖，绝不重试 |
| `SXE9002` | `EmailValidationError` | `code`、`cause?` | 地址非法、检测到 CRLF/NUL 头注入、缺少 `from`/`to`/`subject`/正文、Base64 附件非法，或超出 `maxAttachments`/`maxTotalAttachmentBytes` | 校验用户输入；在队列中标记为 `UnrecoverableJobError` 直送 DLQ |
| `SXE9003` | `EmailTransportError` | `transport`、`retryable`、`statusCode?`、`cause?` | 底层 HTTP / SMTP / 自定义传输失败、超时或请求被取消 | 仅当 `error.retryable === true` 时重试；`false` 时直接告警或送入 DLQ |
| `SXE9004` | `EmailTemplateError` | `template`、`cause?` | 模板未注册、模板渲染函数抛错、返回值非对象或缺少字符串 `subject` | 修复模板代码或入参，绝不盲目重试 |
| `SXE9005` | `EmailClosedError` | `code`、`cause?` | 在已调用 `close()` 的 `Mailer` 或传输器上执行发送、模板注册或 `verify()` | 检查应用停机顺序，确保先停止上游流量/队列再关闭 `Mailer` |
| `SXE9006` | `EmailCapabilityError` | `capability`、`transport`、`cause?` | 底层传输器不支持所请求能力（例如对 `ResendEmailTransport` 或 `WebhookEmailTransport` 调用 `verify()`） | 启动探针中按需跳过或捕获 `SXE9006` 视为“传输器未提供探测接口” |

---

## 下一步

- [自定义传输器、钩子与契约测试](./custom-extensions) — 编写你自己的第三方 HTTP 传输器、多通道故障转移包装器、`onBeforeSend` / `EmailObserver` / `EmailClock` 扩展，并使用 `@sunx/email/testing` 验证契约合规性。
- 返回 [架构与快速上手](./)
