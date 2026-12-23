---
title: 内置传输器
---

# 内置传输器

`@sunxjs/email` 内置了 5 个覆盖测试、开发、现代 HTTP API、企业网关与传统 SMTP 的传输器。其中 4 个完全**零第三方运行时依赖**，仅 `SmtpEmailTransport` 按需延迟加载可选 peer 依赖 `nodemailer`。

---

## 五大内置传输器全景对比

| 传输器 | 导入路径 | 运行时依赖 | `sendBatch()` | `verify()` | `close()` | 典型场景 |
|---|---|---|---|---|---|---|
| `MemoryEmailTransport` | `@sunxjs/email` | 无 | 原生支持 | 支持 | 幂等（保留 `outbox`） | 单元测试与集成测试 |
| `LogEmailTransport` | `@sunxjs/email` | 无 | 有界并发回退（默认 5） | 支持 | 无需释放 | 本地开发调试与结构化审计 |
| `ResendEmailTransport` | `@sunxjs/email/resend` | 原生 `fetch` | 原生支持（100 封/片） | 不支持（抛 `EmailCapabilityError`） | 无需释放 | 现代云端事务邮件 API |
| `WebhookEmailTransport` | `@sunxjs/email/webhook` | 原生 `fetch` | 有界并发回退（默认 5） | 不支持（抛 `EmailCapabilityError`） | 无需释放 | 自建邮件网关、Mailpit、企业通知平台 |
| `SmtpEmailTransport` | `@sunxjs/email/smtp` | 可选 peer `nodemailer` | 有界并发回退（默认 5） | 支持（透传 `transporter.verify()`） | 幂等关闭受管连接池 | 企业邮局、Postfix、AWS SES SMTP |

---

## 1. `MemoryEmailTransport`（`@sunxjs/email`）

零依赖内存传输器，基于环形缓冲区实现 **O(1) 写入与 FIFO 淘汰**，避免长驻开发或测试进程内存无限增长。

### `MemoryEmailTransportOptions`

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxMessages` | `number` | `1000` | 最大保留条数（正整数或 `Infinity`），超出时按 FIFO 淘汰最早记录 |
| `maxBytes` | `number` | `Infinity` | 最大估算总字节上限（主题 + 正文 + 头 + 附件字节），超出时 FIFO 淘汰 |
| `name` | `string` | `"memory"` | 自定义传输器标识名 |

### 常用检查 API

- `transport.outbox`：返回按 FIFO 顺序排列的冻结 `readonly MemoryEmailRecord[]` 快照（每条含 `{ id, sentAt, message }`）
- `transport.size`：当前保留的邮件条数
- `transport.usedBytes`：当前估算占用字节数（仅在设置了有限 `maxBytes` 时累计）
- `transport.last()`：返回最近发送的一封 `MemoryEmailRecord | undefined`
- `transport.findByRecipient(address)`：大小写不敏感检索匹配 `to`/`cc`/`bcc` 的所有记录
- `transport.clear()`：清空内存发件箱
- `transport.close()`：幂等标记关闭，关闭后拒绝新发送（抛 `EmailClosedError`），但**保留已有 `outbox` 便于关停后断言**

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
  subject: "账号激活",
  text: "请点击链接激活账号。",
});

console.log(transport.size); // 1
console.log(transport.last()?.message.subject); // "账号激活"
console.log(transport.findByRecipient("ADA@example.com").length); // 1
transport.clear();
```

---

## 2. `LogEmailTransport`（`@sunxjs/email`）

开发期结构化日志传输器，通过 `@sunxjs/core` `Logger` 输出 `email.log.sent` 事件。**默认不输出邮件正文**（仅记录 `textLength`、`htmlLength`、收件人数、附件数与 `subject`），防止验证码或重置链接泄露到日志系统。

### `LogEmailTransportOptions`

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `logger` | `Logger` | 继承 `Mailer` 包级 Logger，独立使用时自动创建默认 Logger | Core Logger 实例 |
| `level` | `"debug" \| "info"` | `"info"` | 输出日志级别 |
| `includeBody` | `boolean` | `false` | 是否在日志上下文中包含完整 `text`/`html` 正文 |
| `name` | `string` | `"log"` | 自定义传输器标识名 |

```ts
import { createLogger } from "@sunxjs/core";
import { createMailer, LogEmailTransport } from "@sunxjs/email";

const transport = new LogEmailTransport({
  logger: createLogger({ level: "info" }),
  level: "info",
  includeBody: false, // 生产/共享开发环境建议始终保持 false
});

const mailer = createMailer({
  transport,
  from: "dev@example.com",
});

await mailer.send({
  to: "tester@example.com",
  subject: "本地联调测试",
  text: "验证码 123456",
});
```

---

## 3. `ResendEmailTransport`（`@sunxjs/email/resend`）

基于原生 `fetch` 的零依赖 Resend HTTP API 传输器：

- 单封发送调用 `POST /emails`，透传 `Idempotency-Key`、`tags`、`headers`、零拷贝 Base64 附件（含 `content_type` 与内联 `content_id`）及 `transportOptions`（如 `scheduled_at`）；
- 批量发送调用 `POST /emails/batch`，暴露 `maxBatchSize = 100` 自动分片，并在中途失败时通过 `EmailTransportError.results` 返回已成功分片的结果；
- 自动将 HTTP `408` / `429` / `5xx`、超时与网络异常分类为 `retryable: true`，将 `4xx` 鉴权/参数错误与调用方取消分类为 `retryable: false`；
- 未实现 `verify()`，调用 `mailer.verify()` 会显式抛出 `EmailCapabilityError`。

### `ResendEmailTransportOptions`

| 选项 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `apiKey` | `string` | **是** | — | Resend API Key（校验禁止头注入字符） |
| `baseUrl` | `string` | 否 | `"https://api.resend.com"` | API 基地址（支持替换为内网代理或测试桩） |
| `timeout` | `number` | 否 | `10000` | 单次 HTTP 请求超时（毫秒，正整数） |
| `fetch` | `ResendFetchLike` | 否 | `globalThis.fetch` | 自定义 `fetch` 实现，便于离线单元测试 |
| `name` | `string` | 否 | `"resend"` | 自定义传输器标识名 |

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
  subject: "预约发货提醒",
  text: "您的商品将于明日发出。",
  idempotencyKey: "ship-remind-order-9001",
  // 透传 Resend 专有扩展参数（如定时发送）
  transportOptions: {
    scheduled_at: "2026-04-01T09:00:00Z",
  },
});
```

---

## 4. `WebhookEmailTransport`（`@sunxjs/email/webhook`）

基于原生 `fetch` 的通用 HTTP Webhook 传输器，适用于企业内部邮件网关、Mailpit、自建中台或通知微服务。

- 将 `NormalizedEmailMessage` 序列化为标准 JSON 请求体（附件内容自动编码为 Base64）；
- 支持静态 `headers` 与每封邮件动态执行的同步/异步 `sign(body)` 签名钩子（如 HMAC-SHA256），签名头会经过 CRLF/NUL 安全校验；
- 自动透传 `Idempotency-Key` 请求头；
- 结果 ID 提取顺序：响应 JSON 的 `id` → `messageId` → 响应头 `x-message-id` → 自动生成 `whk_<uuid>`；
- 自动将 HTTP `408` / `429` / `5xx`、超时与网络异常分类为 `retryable: true`。

### `WebhookEmailTransportOptions`

| 选项 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `url` | `string` | **是** | — | 目标 Webhook URL（仅允许 `http:` / `https:`） |
| `method` | `"POST" \| "PUT"` | 否 | `"POST"` | HTTP 请求方法 |
| `headers` | `Readonly<Record<string, string>>` | 否 | `Content-Type` / `Accept: application/json` | 附加到每次请求的静态 HTTP 头（如鉴权 Token） |
| `timeout` | `number` | 否 | `10000` | 单次 HTTP 请求超时（毫秒，正整数） |
| `fetch` | `WebhookFetchLike` | 否 | `globalThis.fetch` | 自定义 `fetch` 实现，便于离线测试 |
| `sign` | `WebhookSignHook` | 否 | `undefined` | 签名钩子 `(body: string) => Record<string, string> \| Promise<...>` |
| `name` | `string` | 否 | `"webhook"` | 自定义传输器标识名 |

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

## 5. `SmtpEmailTransport`（`@sunxjs/email/smtp`）

用于对接企业邮局、自建 Postfix 或 AWS SES SMTP 接口。仅在首次调用 `send()` 或 `verify()` 时动态 `import("nodemailer")`；若未安装 `nodemailer`，会抛出包含安装命令指引的 `EmailConfigurationError`。

### `SmtpEmailTransportOptions`

至少需提供 `host`、`url`、`transporter` 或 `createTransport` 之一：

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `host` | `string` | `undefined` | SMTP 服务器主机名（如 `"smtp.example.com"`） |
| `port` | `number` | `undefined` | 端口号（`1`–`65535`，常用 `587` STARTTLS / `465` 隐式 TLS） |
| `secure` | `boolean` | `undefined` | 是否启用隐式 TLS（端口 `465` 通常为 `true`） |
| `auth` | `{ user: string; pass: string }` | `undefined` | SMTP 账号密码认证 |
| `pool` | `boolean` | `undefined` | 是否启用 nodemailer SMTP 连接池 |
| `tls` | `Readonly<Record<string, unknown>>` | `undefined` | 透传给底层 TLS Socket 的选项 |
| `connectionTimeout` | `number` | `undefined` | TCP 连接建立超时（毫秒，正整数） |
| `greetingTimeout` | `number` | `undefined` | SMTP 握手问候超时（毫秒，正整数） |
| `socketTimeout` | `number` | `undefined` | Socket 空闲超时（毫秒，正整数） |
| `url` | `string` | `undefined` | SMTP 连接串（如 `"smtps://user:pass@smtp.example.com:465"`） |
| `transporter` | `SmtpTransporterLike` | `undefined` | 直接注入已构造的 nodemailer Transporter（默认 `ownsTransporter: false`） |
| `createTransport` | `SmtpCreateTransport` | 延迟加载 `nodemailer.createTransport` | 自定义工厂函数，便于离线单测 |
| `ownsTransporter` | `boolean` | 内部创建为 `true`；注入 `transporter` 时为 `false` | `SmtpEmailTransport.close()` 是否关闭底层 transporter |
| `name` | `string` | `"smtp"` | 自定义传输器标识名 |

### SMTP 错误分类规则

- **可重试（`retryable: true`）**：SMTP `4xx` 响应码（如 `421`、`450`、`451`、`452`），以及临时网络/连接码 `ECONNECTION`、`ETIMEDOUT`、`ESOCKET`、`ECONNRESET`、`ECONNREFUSED`、`EPIPE`、`EAI_AGAIN`、`ENOTFOUND`、`ETIME`。
- **不可重试（`retryable: false`）**：SMTP `5xx` 永久退信（如 `550 User unknown`、`535 Auth failed`）及调用方 `AbortSignal` 取消。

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
  // 显式交由 Mailer 托管：作用域结束或应用停机时自动关闭 SMTP 连接池
  ownsTransport: true,
  retry: { maxAttempts: 3, delay: 500, maxDelay: 5_000 },
});

await mailer.verify();
```

:::info 离线单元测试 `SmtpEmailTransport`

无需安装真实 SMTP 服务器甚至无需调用真实 `nodemailer`：通过 `transporter` 或 `createTransport` 注入轻量桩对象（仅需实现 `sendMail()`，可选 `verify()` 与 `close()`）即可完成 100% 离线测试。

:::

---

## 下一步

- [模板与发送安全](/infra/email/templates-and-safety) — 掌握类型化模板、`escapeHtml()`、CRLF 防护、`overrideTo` 安全重定向与 `@sunxjs/queue` 异步削峰。
- [自定义传输器、观测与错误](/infra/email/custom-extensions) — 编写第三方 HTTP 传输器或主备故障转移包装器。
