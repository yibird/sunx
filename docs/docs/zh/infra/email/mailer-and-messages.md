---
title: Mailer 核心 API 与消息发送
---

# `Mailer` 核心 API 与消息发送

`Mailer` 是 `@sunxjs/email` 面向业务层的唯一门面。它统一负责地址规范化、附件编码与限额校验、批量分片与有界并发、选择性指数退避重试以及 `AbortSignal` 协作取消。

---

## 1. `Mailer` 类 API 参考

| 成员 | 签名 | 说明 |
|---|---|---|
| `closed` | `get closed(): boolean` | 当前 `Mailer` 是否已关闭 |
| `transportName` | `get transportName(): string` | 底层 `EmailTransport.name` 标识 |
| `send()` | `send(message: EmailMessage): Promise<EmailSendResult>` | 校验、规范化并发送单封邮件；可重试错误按 `retry` 自动退避重试 |
| `sendBatch()` | `sendBatch(messages: readonly EmailMessage[]): Promise<readonly EmailSendResult[]>` | 全量预校验后批量发送；原生支持时按 `maxBatchSize` 分片，否则按 `batchConcurrency` 有界并发回退 |
| `sendTemplate()` | `sendTemplate(name, data, message: EmailTemplateMessage): Promise<EmailSendResult>` | 渲染已注册模板并与消息字段合并后发送；消息显式字段覆盖模板输出 |
| `registerTemplate()` | `registerTemplate<T>(name: string, renderer: EmailTemplateRenderer<T>): this` | 运行期动态注册或覆盖命名模板（链式返回 `this`） |
| `hasTemplate()` | `hasTemplate(name: string): boolean` | 判断指定名称的模板是否已注册 |
| `verify()` | `verify(): Promise<void>` | 校验底层传输器连通性/凭据；不支持时抛出 `EmailCapabilityError` |
| `close()` | `close(): Promise<void>` | 幂等关闭：等待在途发送排空后，仅在 `ownsTransport` 为 `true` 时调用传输器 `close()` |
| `dispose()` / `[Symbol.asyncDispose]()` | `Promise<void>` | 等价于 `close()`，支持 Core `Disposable` 与 `await using` |
| `onApplicationShutdown()` / `onModuleDestroy()` | `Promise<void>` | `@sunxjs/core` 停机与启动回滚生命周期钩子，等价于 `close()` |

---

## 2. 消息契约：`EmailMessage` 与地址格式

### 三种邮件地址写法（`EmailAddressInput`）

所有地址字段（`from`、`to`、`cc`、`bcc`、`replyTo`、`overrideTo`）均支持以下三种输入形式，并统一规范化为冻结的 `NormalizedEmailAddress`（`{ name?: string; address: string }`）：

1. **纯邮箱字符串**：`"alice@example.com"`
2. **RFC 5322 显示名格式**：`"Sunx 账单中心 <billing@example.com>"`（含逗号、句点、引号等特殊字符的显示名在格式化时会自动转义并加双引号）
3. **结构化对象**：`{ name: "Bob, Finance", address: "bob@example.com" }`

### `EmailMessage` 字段参考

`EmailMessage` 要求至少提供非空的 `text` 或 `html` 正文之一：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `from` | `EmailAddressInput` | 否（无默认 `from` 时必填） | 发件人；省略时回退到 `MailerOptions.from` |
| `to` | `EmailAddressInput \| readonly EmailAddressInput[]` | **是** | 主收件人（至少 1 个合法地址） |
| `cc` | `EmailAddressInput \| readonly EmailAddressInput[]` | 否 | 抄送收件人 |
| `bcc` | `EmailAddressInput \| readonly EmailAddressInput[]` | 否 | 密送收件人 |
| `replyTo` | `EmailAddressInput \| readonly EmailAddressInput[]` | 否 | 回复地址；省略时回退到 `MailerOptions.replyTo` |
| `subject` | `string` | **是** | 邮件主题（去空白后不可为空，禁止 `\r`/`\n`/`\0`） |
| `text` | `string` | 与 `html` 至少其一 | 纯文本正文 |
| `html` | `string` | 与 `text` 至少其一 | HTML 正文 |
| `attachments` | `readonly EmailAttachmentInput[]` | 否 | 附件列表（受 `maxAttachments` 与 `maxTotalAttachmentBytes` 限制） |
| `headers` | `Readonly<Record<string, string>>` | 否 | 自定义邮件头（与默认头大小写不敏感合并，单封优先） |
| `tags` | `readonly EmailTag[]` | 否 | 业务标签 `{ name: string; value: string }`（供 Resend、Webhook 等使用） |
| `idempotencyKey` | `string` | 否 | 幂等键（透传给 Resend/Webhook 等防止重试重复投递） |
| `signal` | `AbortSignal` | 否 | 取消信号，可中断传输请求及重试退避等待 |
| `transportOptions` | `Readonly<Record<string, unknown>>` | 否 | 透传给底层传输器的扩展参数（例如 Resend 的 `scheduled_at`） |

### `EmailSendResult` 返回值

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 传输层返回的邮件唯一标识 |
| `transport` | `string` | 实际执行发送的传输器名称 |
| `accepted` | `readonly string[]` | 已被传输层接受的收件人邮箱列表 |
| `rejected` | `readonly string[] \| undefined` | 被传输层拒收的收件人列表（如 SMTP 部分拒收） |
| `response` | `unknown` | 传输层返回的原始响应对象（便于审计或排障） |

---

## 3. 附件与内联 `cid:` 图片（`EmailAttachmentInput`）

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `filename` | `string` | **是** | — | 附件文件名（非空，禁止任何 ASCII 控制字符） |
| `content` | `string \| Uint8Array \| ArrayBuffer \| ArrayBufferView \| Blob` | **是** | — | 附件内容；规范化后复制为独立 `Uint8Array`，隔离后续外部修改 |
| `contentType` | `string` | 否 | 按扩展名推断 | MIME 类型；覆盖 `pdf`/`csv`/`png`/`jpg`/`webp`/`zip`/`ics`/`docx` 等 30+ 扩展名，未知扩展名回退 `application/octet-stream` |
| `cid` | `string` | 否 | `undefined` | 内联 Content-ID，用于在 HTML 正文中通过 `<img src="cid:..." />` 内嵌图片 |
| `encoding` | `"utf8" \| "base64"` | 否 | `"utf8"` | `content` 为字符串时的解码方式；`"base64"` 会执行严格格式校验 |

:::info 附件限额与零拷贝 Base64

- 默认单封邮件上限为 **`maxAttachments: 20`** 与 **`maxTotalAttachmentBytes: 25 MiB`**（可在 `MailerOptions` 中按需调整），超限时在发送前立刻抛出 `EmailValidationError`。
- `ResendEmailTransport` 与 `WebhookEmailTransport` 序列化附件时直接基于 `Uint8Array` 底层缓冲区切片执行零拷贝 Base64 编码，避免大附件触发整块内存复制。

:::

---

## 4. 完整示例：富文本、附件、内联图片、批量与校验

保存为 `demo-email.ts` 并运行 `bun run demo-email.ts` 即可完整体验核心发信能力：

```ts
// demo-email.ts — 运行命令：bun run demo-email.ts
import { createMailer, MemoryEmailTransport } from "@sunxjs/email";

const transport = new MemoryEmailTransport({ maxMessages: 100 });

await using mailer = createMailer({
  transport,
  ownsTransport: true,
  from: { name: "Sunx 账单中心", address: "billing@example.com" },
  replyTo: "Support <support@example.com>",
  headers: { "X-App-Env": "demo" },
});

// 1. 连通性校验（Memory / Log / SMTP 支持；Resend / Webhook 会抛出 EmailCapabilityError）
await mailer.verify();

// 2. 发送全功能邮件：多收件人 + 双格式正文 + 多种附件 + cid 内联图 + 标签 + 幂等键
const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const receipt = await mailer.send({
  to: [
    "alice@example.com",
    { name: "Bob, Finance", address: "bob@example.com" },
  ],
  cc: ["Audit <audit@example.com>"],
  bcc: ["archive@example.com"],
  replyTo: ["billing-help@example.com"],
  subject: "2026 年 3 月账单已出炉",
  text: "您好，2026 年 3 月对账单已附在邮件中，请查收。",
  html: [
    '<p>您好，请查收附件中的 <strong>2026 年 3 月对账单</strong>。</p>',
    '<p><img src="cid:brand-logo@sunx" alt="Sunx Logo" /></p>',
  ].join(""),
  attachments: [
    // UTF-8 文本附件，省略 contentType 时自动推断为 text/csv; charset=utf-8
    {
      filename: "statement-2026-03.csv",
      content: "item,amount\nCloud Hosting,199.00\n",
    },
    // Base64 字符串附件（严格校验并解码为 Uint8Array）
    {
      filename: "notes.txt",
      content: Buffer.from("Paid via auto-debit.\n").toString("base64"),
      encoding: "base64",
    },
    // 二进制内联图片（对应 HTML 中的 cid:brand-logo@sunx）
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

console.log("单封发送成功:", {
  id: receipt.id,
  transport: receipt.transport,
  accepted: receipt.accepted,
});

// 3. 批量发送（先全量校验，再分片/并发投递）
const batchResults = await mailer.sendBatch([
  {
    to: "user1@example.com",
    subject: "系统维护通知",
    text: "周日 02:00 将进行 10 分钟维护。",
    idempotencyKey: "maint-202603-u1",
  },
  {
    to: "user2@example.com",
    subject: "系统维护通知",
    text: "周日 02:00 将进行 10 分钟维护。",
    idempotencyKey: "maint-202603-u2",
  },
]);

console.log("批量发送条数:", batchResults.length);
console.log("内存发件箱总数:", transport.size);
```

---

## 5. `sendBatch()` 分片、并发回退与部分结果恢复

`mailer.sendBatch(messages)` 在不同传输器上提供一致、可预测的语义：

1. **全量预校验（Fail-Fast）**：在发出第一封邮件前，先对整批消息依次执行地址、主题、头、附件与 `onBeforeSend` 校验。任一条目非法会立刻抛出 `EmailValidationError`，**绝不产生部分发送**。
2. **原生批量分片**：若底层传输器实现了 `sendBatch()`，会按 `transport.maxBatchSize`（例如 `ResendEmailTransport` 为 `100`）自动分片并**逐片重试**；当启用重试且某分片首条未提供 `idempotencyKey` 时，`Mailer` 会自动为该分片生成稳定 UUID 幂等键，避免重试导致已成功分片重复投递。
3. **有界并发回退**：若底层传输器未实现 `sendBatch()`（如 `LogEmailTransport`、`WebhookEmailTransport`、`SmtpEmailTransport`），`Mailer` 自动以 `batchConcurrency`（默认 **`5`**）的固定工作协程池并发逐封发送并按输入顺序收集结果。
4. **部分成功结果可恢复**：如果在中途某个分片或某封邮件失败，抛出的 `EmailTransportError` 会在 **`error.results`** 属性上附带所有已成功提交的 `EmailSendResult` 快照，方便业务层精准记录已发送项、仅补发剩余邮件：

```ts
import { EmailTransportError } from "@sunxjs/email";

try {
  await mailer.sendBatch(messages);
} catch (error) {
  if (error instanceof EmailTransportError && error.results) {
    console.warn(`批量发送中途失败，已完成 ${error.results.length} 封`);
    // 可结合 error.results 标记已完成项，避免重复补发
  }
  throw error;
}
```

---

## 6. 精准指数退避重试与 `AbortSignal` 取消

网络瞬断、HTTP `429` 限流或上游 `5xx` 抖动适合自动重试，但对参数错误、鉴权失败或 SMTP `550` 永久退信重试毫无意义。`Mailer` 只对明确标记为 `retryable === true` 的 `EmailTransportError` 执行重试。

### `EmailRetryOptions` 配置表

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxAttempts` | `number` | `1`（默认不重试） | 最大尝试次数（含首次发送），正整数 |
| `delay` | `number` | `200` | 首次重试基础退避延迟（毫秒），非负整数 |
| `maxDelay` | `number` | `Math.max(5000, delay)` | 单次退避延迟上限（毫秒），须 `>= delay` |
| `jitter` | `boolean` | `true` | 是否叠加 `[0.5x, 1.0x]` 随机抖动，避免多实例惊群 |

第 `attempt` 次失败后的等待毫秒数计算公式：

```ts
const exponential = Math.min(maxDelay, delay * 2 ** (attempt - 1));
const wait = jitter
  ? Math.round(exponential * (0.5 + Math.random() * 0.5))
  : exponential;
```

### 重试触发条件与 `AbortSignal`

- **触发条件**（须同时满足）：`attempt < maxAttempts`、错误为 `EmailTransportError` 且 `error.retryable === true`、且 `signal?.aborted` 为 `false`。
- **绝不重试**：`EmailValidationError`、`EmailTemplateError`、`EmailClosedError`、`EmailCapabilityError`、`retryable: false` 的 `EmailTransportError`（如 HTTP `400`/`401`/`403`/`422`、SMTP `5xx`）以及已中止的 `AbortSignal`。
- **协作取消**：传入 `signal: AbortSignal.timeout(5_000)`（或队列 `job.signal`）时，不仅能中止在途 HTTP/SMTP 请求，还能立刻打断重试退避休眠；在 `sendBatch()` 中会自动合并同片内的多个 `AbortSignal`。所有内部定时器均调用 `.unref?.()`，不会阻塞进程退出。

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(new Error("Request deadline exceeded")), 5_000);

await mailer.send({
  to: "ada@example.com",
  subject: "限时通知",
  text: "此请求若超过 5 秒将自动中止。",
  signal: controller.signal,
});
```

---

## 下一步

- [内置传输器](/infra/email/transports) — 查看全部 5 个内置与子路径传输器的配置参数与行为差异。
- [模板与发送安全](/infra/email/templates-and-safety) — 深入类型化模板、`escapeHtml()`、`overrideTo` 防误发与 `@sunxjs/queue` 异步发信。
