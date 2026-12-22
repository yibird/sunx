# @sunxjs/email 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 稳定公共入口仅包含 `package.json` 中声明的 5 个导出路径：
  - `@sunxjs/email`（`packages/email/index.ts`）：核心门面、模块、内置内存/日志传输、`escapeHtml` 与错误体系（零第三方依赖）。
  - `@sunxjs/email/resend`（`packages/email/src/transports/resend.ts`）：Resend HTTP API 传输器（原生 `fetch`，零第三方依赖）。
  - `@sunxjs/email/webhook`（`packages/email/src/transports/webhook.ts`）：通用 HTTP Webhook 传输器（原生 `fetch`，零第三方依赖）。
  - `@sunxjs/email/smtp`（`packages/email/src/transports/smtp/index.ts`）：SMTP 传输器（可选 peer `nodemailer`）。
  - `@sunxjs/email/testing`（`packages/email/src/testing/contracts.ts`）：`verifyEmailTransportContract()` 传输层契约测试套件。
- 根入口不导入 `./resend`、`./webhook`、`./smtp` 或 `./testing`；`src/` 下其余深路径与 `Mailer` 构造函数内部参数不属于稳定公共契约。
- 公共运行时导出清单由 `test/public-api.test.ts` 固定，无默认导出（`default`）。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（依赖原生 `fetch`、`Bun.escapeHTML`、`crypto.randomUUID` 与 `AbortController`）。
- 仅依赖 `@sunxjs/core`；`nodemailer` 为 `@sunxjs/email/smtp` 的可选 `peerDependencies`，采用延迟动态导入，未安装时不影响其他子路径使用。

## 校验、安全与重定向语义

- 严格拒绝地址、显示名、主题、自定义邮件头、`onBeforeSend` 注入头、附件名、`contentType`、`cid`、标签与 `idempotencyKey` 中的 `\r`、`\n`、`\0` 头注入字符，命中抛出 `EmailValidationError`。
- 单封邮件附件数量上限默认 `20`，总字节上限默认 `25 MiB`（可通过 `maxAttachments` 与 `maxTotalAttachmentBytes` 覆盖）；附件内容统一拷贝为独立 `Uint8Array` 以隔离调用方后续变更。
- `overrideTo` 生效时替换 `to`、清空 `cc` 与 `bcc`，并将原始收件人以格式化字符串写入 `X-Sunx-Original-To`（以及存在时的 `X-Sunx-Original-Cc`、`X-Sunx-Original-Bcc`）。
- `sendBatch()` 在触达底层传输前先完成全部消息校验，任一消息非法即整体失败；传输器未实现原生 `sendBatch()` 时顺序逐封回退。

## 重试、能力与资源所有权

- `Mailer` 默认不重试（`retry.maxAttempts = 1`）；仅在显式配置 `maxAttempts > 1` 且错误为 `EmailTransportError` 且 `retryable === true` 时触发指数退避重试。
- `AbortSignal` 触发取消后立即中止当前操作或退避等待，且归类为 `retryable: false`，不会继续重试。
- 重试退避与 HTTP 超时定时器均调用 `.unref?.()`，避免未完成定时器阻塞进程优雅退出。
- `MemoryEmailTransport` 默认上限 `maxMessages: 1000`（超限按 FIFO 淘汰最早记录），防止长驻进程内存无限增长；显式传入 `maxMessages: Infinity` 可关闭上限。
- 传输器未实现 `verify()` 时，调用 `Mailer.verify()` 抛出 `EmailCapabilityError`。
- `Mailer` 默认只关闭自身自动创建的默认 `MemoryEmailTransport`；外部传入的传输器除非显式设置 `ownsTransport: true`，否则不由 `Mailer.close()` 关闭。
- `SmtpEmailTransport` 默认只关闭由自身经 `createTransport` 或 `nodemailer` 创建的 transporter；通过 `options.transporter` 直接注入的实例除非显式设置 `ownsTransporter: true`，否则不由其关闭。

## Core 集成、日志与观测

- `EmailModule.forRoot()` 与 `EmailModule.forRootAsync()` 均单次急切校验并规范化配置，在容器中导出 `Mailer`，自动通过 `packageLogger(logger, "email")` 单次绑定 Core `LOGGER`。
- `Mailer` 实现 `onApplicationShutdown()`、`onModuleDestroy()`、`dispose()` 与标准 `[Symbol.asyncDispose]()`，`close()` 幂等并在应用停机、启动回滚或 `await using` 作用域退出时自动触发。
- 结构化日志包含稳定 `event`（如 `email.sent`、`email.retrying`、`email.sendFailed`、`email.beforeSendFailed`、`email.log.sent`），默认不输出收件人隐私邮箱或完整正文。
- 支持通过 `observer` 与 `observers` 注册一个或多个 `EmailObserver`（合并执行）；每个观测器及 `Logger` 的同步异常与异步拒绝均独立隔离，不影响其他观测器或业务结果。
- `onBeforeSend` 钩子在消息规范化完成后、底层传输前运行，用于注入 `X-Request-Id`、`traceparent` 等追踪关联头；钩子自身异常被隔离并回退原邮件头，写入的头仍须通过 CRLF/NUL 安全校验。

## 错误契约

所有邮件错误均继承自 `EmailError`（包含 `EmailConfigurationError`、`EmailValidationError`、`EmailTransportError`、`EmailTemplateError`、`EmailClosedError`、`EmailCapabilityError`）；调用方应使用 `instanceof` 分类，不要解析错误消息文本。
