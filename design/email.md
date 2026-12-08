# `@sunx/email` 设计文档

> 版本：1.0
> 状态：已定稿并实施
> 包名：`@sunx/email`
> 运行时基线：Bun 1.4.4+
> 错误码段：`SXE9000`–`SXE9999`（`EMAIL_ERROR_CODES`）

---

## 1. 目标与定位

`@sunx/email` 为 Sunx 应用提供统一、安全、可测试、**核心零第三方运行时依赖**的邮件发送基础设施，屏蔽内存/日志测试传输、现代 HTTP 邮件 API（Resend、自定义 Webhook 网关）与传统 SMTP（通过可选 peer `nodemailer`）之间的差异。

### 核心目标
1. **统一发送契约**：`send`、`sendBatch`、`sendTemplate`、`verify`、`close`，兼容单收件人/多收件人、`cc`/`bcc`/`replyTo`、`text`/`html`、附件（含内联 `cid`）、自定义头、幂等键与标签。
2. **默认安全防线**：
   - 严格防御 **Email Header Injection**（拒绝地址、显示名、主题、自定义头、附件名中的 `\r`/`\n`/`\0`）。
   - 收件人地址与发件人格式校验；空收件人或空正文（既无 `text`/`html` 也无 `template`）快速失败。
   - 附件数量上限（默认 `20`）与总字节上限（默认 `25 MiB`），防止大附件耗尽内存。
   - 预发/测试环境 **收件人安全重定向（`overrideTo`）**：强制把所有外发邮件重定向到测试邮箱，并在自定义头保留原始收件人，避免测试环境误发真实用户。
3. **零依赖核心 + 按需子路径传输层**：
   - `@sunx/email`：核心 `Mailer`、`EmailModule`、模板注册表、`MemoryEmailTransport`、`LogEmailTransport`（零第三方依赖）。
   - `@sunx/email/resend`：`ResendEmailTransport`（基于 Bun 原生 `fetch`，零第三方依赖，支持批量发送、幂等键、附件 Base64 与 429/5xx 可重试识别）。
   - `@sunx/email/webhook`：`WebhookEmailTransport`（基于 Bun 原生 `fetch`，零第三方依赖，适配自建邮件网关、Mailpit 或企业通知服务）。
   - `@sunx/email/smtp`：`SmtpEmailTransport`（可选 peer `nodemailer`，延迟动态导入并支持注入客户端工厂便于离线单测）。
   - `@sunx/email/testing`：`verifyEmailTransportContract()` 传输层契约测试套件。
4. **可控重试与可观测性**：
   - 支持显式配置可重试传输错误（如 HTTP 429/5xx、SMTP 4xx）的指数退避重试，支持 `AbortSignal` 取消。
   - 提供 `EmailObserver`（旁路同步/异步异常全隔离，不暴露收件人隐私地址）与 `@sunx/core` 生命周期集成（`onApplicationShutdown` / `onModuleDestroy` / `dispose`）。

### 非目标
- 不内置持久化异步发信队列（异步削峰与跨进程重试应由 `@sunx/queue` + `@sunx/email` 组合完成）。
- 不内置重型模板引擎或 JSX 渲染器（通过轻量 `EmailTemplate` 注册函数无缝接入 React Email / MJML / Handlebars / 自定义函数）。
- 不负责接收邮件（IMAP/POP3）或退信 Webhook 路由解析。

---

## 2. 架构与包布局

```text
packages/email/
├── index.ts                     # 核心稳定导出面（零第三方依赖）
├── package.json                 # 子路径导出：. / ./resend / ./webhook / ./smtp / ./testing
├── bunfig.toml
├── COMPATIBILITY.md
├── README.md
├── examples/basic.ts
└── src/
    ├── errors.ts                # EMAIL_ERROR_CODES (SXE9000–SXE9999) 与错误类
    ├── contracts.ts             # EmailMessage、EmailTransport、EmailObserver、EmailTemplate 等契约
    ├── normalize.ts             # 地址/头部/附件校验与 CRLF 注入防护
    ├── template.ts              # 模板注册表与 escapeHtml 辅助
    ├── mailer.ts                # Mailer 核心门面、重试退避、overrideTo、观测与生命周期
    ├── module.ts                # EmailModule.forRoot / forRootAsync 与 createMailer
    ├── transports/
    │   ├── memory.ts            # MemoryEmailTransport（测试/开发内置）
    │   ├── log.ts               # LogEmailTransport（基于 Core Logger 开发期输出）
    │   ├── resend.ts            # ResendEmailTransport（子路径 ./resend，原生 fetch）
    │   ├── webhook.ts           # WebhookEmailTransport（子路径 ./webhook，原生 fetch）
    │   └── smtp.ts              # SmtpEmailTransport（子路径 ./smtp，可选 peer nodemailer）
    └── testing/
        └── contracts.ts         # verifyEmailTransportContract()（子路径 ./testing）
```

---

## 3. 错误码约定（`EMAIL_ERROR_CODES`）

| 错误码 | 错误类 | 场景 |
|---|---|---|
| `SXE9000` | `EmailError` | 邮件模块错误基类 |
| `SXE9001` | `EmailConfigurationError` | 选项、默认发件人、重试参数或传输配置非法 |
| `SXE9002` | `EmailValidationError` | 地址非法、CRLF 头注入、缺少正文/收件人或附件超限 |
| `SXE9003` | `EmailTransportError` | 底层传输失败（含 `transport`、`retryable`、`statusCode` 与 `cause`） |
| `SXE9004` | `EmailTemplateError` | 模板未注册或模板渲染失败 |
| `SXE9005` | `EmailClosedError` | 在已关闭的 `Mailer` 上尝试发送或校验 |
| `SXE9006` | `EmailCapabilityError` | 传输层不支持所请求的能力（如 `verify()`） |

---

## 4. 快速使用示例

```ts
import { createApp, defineModule } from "@sunx/core";
import { EmailModule, Mailer, MemoryEmailTransport } from "@sunx/email";

const emailModule = EmailModule.forRoot({
  from: { name: "Sunx", address: "no-reply@example.com" },
  transport: new MemoryEmailTransport(),
  templates: {
    welcome: (data: { name: string }) => ({
      subject: `欢迎加入，${data.name}`,
      text: `你好 ${data.name}，欢迎使用 Sunx！`,
    }),
  },
});

const app = createApp(defineModule({ imports: [emailModule] }));
await app.init();

const mailer = app.get(Mailer);
await mailer.sendTemplate("welcome", { name: "Ada" }, { to: "ada@example.com" });
await app.close();
```
