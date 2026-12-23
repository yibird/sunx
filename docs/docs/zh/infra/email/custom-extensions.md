---
title: 自定义传输器、观测与错误
---

# 自定义传输器、观测与错误

除 5 个内置传输器外，`@sunxjs/email` 将全部扩展点抽象为正交的 TypeScript 契约，并提供了结构化的 7 类 `EmailError` 错误体系：

| 扩展契约 | 作用 | 典型场景 |
|---|---|---|
| `EmailTransport` | 底层邮件投递通道 | 对接 Postmark / SendGrid / AWS SES、实现主备 Failover 或域名白名单拦截 |
| `EmailBeforeSendHook` (`onBeforeSend`) | 发送前同步头注入钩子 | 注入链路追踪头（`traceparent` / `X-Request-Id`）、租户 ID、一键退订头 |
| `EmailObserver` (`observer` / `observers[]`) | 零隐私旁路观测器 | 上报 Prometheus / OpenTelemetry 指标、失败告警与延迟统计 |
| `EmailClock` (`clock`) | 时钟与退避休眠抽象 | 1 毫秒内确定性测试指数退避与 `AbortSignal` 取消 |
| `verifyEmailTransportContract`（`@sunxjs/email/testing`） | 官方契约测试套件 | 自动验收自定义传输器是否满足全部协议约束 |

---

## 1. `EmailTransport` 契约与 `NormalizedEmailMessage` 保证

```ts
export interface EmailTransport {
  readonly name: string;
  readonly maxBatchSize?: number;
  send(message: NormalizedEmailMessage): Promise<EmailSendResult>;
  sendBatch?(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]>;
  verify?(): Promise<void>;
  close?(): Promise<void> | void;
}
```

### `Mailer` 已经替你保证的不变量

传给 `transport.send(message)` 的 `NormalizedEmailMessage` 已经是深度校验并冻结的不可变对象：

- `from` 必然存在且已规范化；`to` 至少包含 1 个合法地址，`cc`、`bcc`、`replyTo` 均为冻结数组；
- `overrideTo` 重定向已执行完毕，原始收件人已写入 `X-Sunx-Original-*`；
- `subject` 非空且不含 `\r`/`\n`/`\0`；`text` 与 `html` 至少有一个非空；
- `attachments` 已通过数量与总字节限额检查，内容均为独立 `Uint8Array`，`contentType` 已推断补全；
- `headers` 已合并默认头、模板头、消息头、`overrideTo` 头与 `onBeforeSend` 头并通过安全校验；`tags` 已清洗完毕。

### 自定义传输器的四条核心规则

1. **准确标注 `EmailTransportError.retryable`**：网络故障、请求超时、HTTP `408`/`429`/`5xx`、SMTP `4xx` 设置 `retryable: true`；永久 `4xx` 错误与调用方 `AbortSignal` 取消设置 `retryable: false`。
2. **`EmailSendResult.transport` 必须等于 `this.name`**：返回非空 `id` 与已接受收件人列表 `accepted`。
3. **显式声明可选能力**：不支持 `verify()` 时直接省略（或抛出 `EmailCapabilityError`）；支持原生批量且存在单批上限时设置 `maxBatchSize`，让 `Mailer` 自动分片与逐片重试。
4. **幂等 `close()` 与关闭后拒绝**：多次调用 `close()` 不应报错；关闭后再调用 `send()` / `verify()` 应抛出 `EmailClosedError`。

---

## 2. 示例 1：第三方 HTTP 传输器（`PostmarkEmailTransport`）

下面实现一个零第三方依赖、支持 `send()`、`maxBatchSize = 500` 原生 `sendBatch()`、`verify()`、超时控制与 `AbortSignal` 的 Postmark 传输器（对接 SendGrid、Mailgun 或 AWS SES HTTP API 写法一致）：

```ts
// postmark-transport.ts
import {
  EmailConfigurationError,
  EmailTransportError,
  type EmailSendResult,
  type EmailTransport,
  type NormalizedEmailAddress,
  type NormalizedEmailMessage,
} from "@sunxjs/email";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PostmarkEmailTransportOptions {
  readonly serverToken: string;
  readonly baseUrl?: string;
  readonly messageStream?: string;
  /** 单次请求超时毫秒数，默认 10000。 */
  readonly timeout?: number;
  readonly fetch?: FetchLike;
  readonly name?: string;
}

const POSTMARK_BATCH_LIMIT = 500;

function formatAddress(addr: NormalizedEmailAddress): string {
  if (!addr.name) return addr.address;
  const escaped = addr.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}" <${addr.address}>`;
}

function collectRecipients(msg: NormalizedEmailMessage): readonly string[] {
  return Object.freeze([
    ...msg.to.map((i) => i.address),
    ...msg.cc.map((i) => i.address),
    ...msg.bcc.map((i) => i.address),
  ]);
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class PostmarkEmailTransport implements EmailTransport {
  readonly name: string;
  readonly maxBatchSize = POSTMARK_BATCH_LIMIT;
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #messageStream: string;
  readonly #timeout: number;
  readonly #fetch: FetchLike;

  constructor(options: PostmarkEmailTransportOptions) {
    if (!options.serverToken || options.serverToken.trim().length === 0) {
      throw new EmailConfigurationError("PostmarkEmailTransport requires a non-empty serverToken.");
    }
    this.name = options.name?.trim() || "postmark";
    this.#token = options.serverToken.trim();
    this.#baseUrl = (options.baseUrl ?? "https://api.postmarkapp.com").replace(/\/+$/, "");
    this.#messageStream = options.messageStream ?? "outbound";
    this.#timeout = options.timeout ?? 10_000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    const signals = message.signal ? [message.signal] : [];
    const data = (await this.#request("POST", "/email", this.#toPayload(message), signals)) as {
      MessageID?: string;
      ErrorCode?: number;
      Message?: string;
    };

    if (!data?.MessageID || (data.ErrorCode !== undefined && data.ErrorCode !== 0)) {
      throw new EmailTransportError(
        this.name,
        `Postmark rejected email: ${data?.Message ?? "missing MessageID"}`,
        { retryable: false },
      );
    }

    return Object.freeze({
      id: data.MessageID,
      transport: this.name,
      accepted: collectRecipients(message),
      response: data,
    });
  }

  async sendBatch(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]> {
    if (messages.length === 0) return Object.freeze([]);
    const results: EmailSendResult[] = [];

    for (let offset = 0; offset < messages.length; offset += POSTMARK_BATCH_LIMIT) {
      const chunk = messages.slice(offset, offset + POSTMARK_BATCH_LIMIT);
      const signals = [...new Set(chunk.flatMap((m) => (m.signal ? [m.signal] : [])))];
      const items = (await this.#request(
        "POST",
        "/email/batch",
        chunk.map((m) => this.#toPayload(m)),
        signals,
      )) as Array<{ MessageID?: string; ErrorCode?: number; Message?: string }>;

      if (!Array.isArray(items) || items.length !== chunk.length) {
        throw new EmailTransportError(this.name, "Postmark batch response length mismatch.", {
          retryable: false,
          results,
        });
      }

      for (let i = 0; i < chunk.length; i++) {
        const entry = items[i]!;
        if (!entry.MessageID || (entry.ErrorCode !== undefined && entry.ErrorCode !== 0)) {
          throw new EmailTransportError(
            this.name,
            `Postmark batch item ${offset + i} failed: ${entry.Message ?? "missing MessageID"}`,
            { retryable: false, results },
          );
        }
        results.push(
          Object.freeze({
            id: entry.MessageID,
            transport: this.name,
            accepted: collectRecipients(chunk[i]!),
            response: entry,
          }),
        );
      }
    }

    return Object.freeze(results);
  }

  async verify(): Promise<void> {
    await this.#request("GET", "/server", undefined, []);
  }

  #toPayload(message: NormalizedEmailMessage): Record<string, unknown> {
    const headers = Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value }));
    if (message.idempotencyKey) {
      headers.push({ Name: "X-Idempotency-Key", Value: message.idempotencyKey });
    }
    return {
      From: formatAddress(message.from),
      To: message.to.map(formatAddress).join(", "),
      ...(message.cc.length > 0 ? { Cc: message.cc.map(formatAddress).join(", ") } : {}),
      ...(message.bcc.length > 0 ? { Bcc: message.bcc.map(formatAddress).join(", ") } : {}),
      ...(message.replyTo.length > 0
        ? { ReplyTo: message.replyTo.map(formatAddress).join(", ") }
        : {}),
      Subject: message.subject,
      ...(message.text !== undefined ? { TextBody: message.text } : {}),
      ...(message.html !== undefined ? { HtmlBody: message.html } : {}),
      ...(headers.length > 0 ? { Headers: headers } : {}),
      ...(message.tags.length > 0 ? { Tag: message.tags[0]!.value } : {}),
      ...(message.attachments.length > 0
        ? {
            Attachments: message.attachments.map((att) => ({
              Name: att.filename,
              Content: encodeBase64(att.content),
              ContentType: att.contentType,
              ...(att.cid !== undefined ? { ContentID: `cid:${att.cid}` } : {}),
            })),
          }
        : {}),
      MessageStream: this.#messageStream,
      ...(message.transportOptions ?? {}),
    };
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signals: readonly AbortSignal[],
  ): Promise<unknown> {
    for (const sig of signals) {
      if (sig.aborted) {
        throw new EmailTransportError(this.name, "Postmark request was aborted.", {
          retryable: false,
          cause: sig.reason,
        });
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let callerReason: unknown;
    const cleanups: Array<() => void> = [];

    for (const sig of signals) {
      const onAbort = () => {
        callerAborted = true;
        callerReason = sig.reason;
        controller.abort(sig.reason);
      };
      sig.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener("abort", onAbort));
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Postmark API timed out after ${this.#timeout}ms.`));
    }, this.#timeout);
    timer.unref?.();

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          "X-Postmark-Server-Token": this.#token,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (cause) {
      if (callerAborted) {
        throw new EmailTransportError(this.name, "Postmark request was aborted.", {
          retryable: false,
          cause: callerReason ?? cause,
        });
      }
      if (timedOut) {
        throw new EmailTransportError(
          this.name,
          `Postmark API timed out after ${this.#timeout}ms.`,
          { retryable: true, cause },
        );
      }
      throw new EmailTransportError(this.name, "Postmark network request failed.", {
        retryable: true,
        cause,
      });
    } finally {
      clearTimeout(timer);
      for (const cleanup of cleanups) cleanup();
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText);
      throw new EmailTransportError(
        this.name,
        `Postmark API failed (${response.status}): ${detail.slice(0, 300)}`,
        { retryable: isRetryableStatus(response.status), statusCode: response.status },
      );
    }

    return response.json();
  }
}
```

---

## 3. 示例 2：主备故障转移包装器（`FailoverEmailTransport`）

利用装饰器模式组合任意两个 `EmailTransport`（例如主通道 Resend、备通道 SMTP）：仅在主通道遇到可重试故障或 `429`/`5xx` 且请求未被取消时切换至备通道，绝不掩盖参数或鉴权错误：

```ts
// failover-transport.ts — 运行命令：bun run failover-transport.ts
import {
  createMailer,
  EmailClosedError,
  EmailTransportError,
  MemoryEmailTransport,
  type EmailSendResult,
  type EmailTransport,
  type NormalizedEmailMessage,
} from "@sunxjs/email";

export interface FailoverEmailTransportOptions {
  readonly primary: EmailTransport;
  readonly fallback: EmailTransport;
  readonly name?: string;
  readonly shouldFailover?: (error: unknown) => boolean;
  readonly onFailover?: (info: {
    readonly from: string;
    readonly to: string;
    readonly error: unknown;
  }) => void;
}

function defaultShouldFailover(error: unknown): boolean {
  return (
    error instanceof EmailTransportError &&
    (error.retryable ||
      (error.statusCode !== undefined && (error.statusCode === 429 || error.statusCode >= 500)))
  );
}

export class FailoverEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #primary: EmailTransport;
  readonly #fallback: EmailTransport;
  readonly #shouldFailover: (error: unknown) => boolean;
  readonly #onFailover?: FailoverEmailTransportOptions["onFailover"];
  #closed = false;

  constructor(options: FailoverEmailTransportOptions) {
    this.name =
      options.name?.trim() || `failover(${options.primary.name}->${options.fallback.name})`;
    this.#primary = options.primary;
    this.#fallback = options.fallback;
    this.#shouldFailover = options.shouldFailover ?? defaultShouldFailover;
    this.#onFailover = options.onFailover;
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    this.#assertOpen();
    try {
      return this.#wrapResult(await this.#primary.send(message));
    } catch (error) {
      if (message.signal?.aborted || !this.#shouldFailover(error)) {
        throw error;
      }
      try {
        this.#onFailover?.({ from: this.#primary.name, to: this.#fallback.name, error });
      } catch {
        // 隔离告警回调异常
      }
      return this.#wrapResult(await this.#fallback.send(message));
    }
  }

  async sendBatch(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]> {
    this.#assertOpen();
    if (messages.length === 0) return Object.freeze([]);
    const results: EmailSendResult[] = [];
    for (const message of messages) {
      results.push(await this.send(message));
    }
    return Object.freeze(results);
  }

  async verify(): Promise<void> {
    this.#assertOpen();
    try {
      if (typeof this.#primary.verify === "function") {
        await this.#primary.verify();
        return;
      }
    } catch (primaryError) {
      if (typeof this.#fallback.verify === "function") {
        await this.#fallback.verify();
        return;
      }
      throw primaryError;
    }
    if (typeof this.#fallback.verify === "function") {
      await this.#fallback.verify();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([this.#primary.close?.(), this.#fallback.close?.()]);
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new EmailClosedError(`Email transport "${this.name}" is closed.`);
    }
  }

  #wrapResult(result: EmailSendResult): EmailSendResult {
    return Object.freeze({
      ...result,
      transport: this.name,
      response: { delegatedTransport: result.transport, raw: result.response },
    });
  }
}

if (import.meta.main) {
  const brokenPrimary: EmailTransport = {
    name: "resend-primary",
    async send() {
      throw new EmailTransportError("resend-primary", "Upstream unavailable", {
        retryable: true,
        statusCode: 503,
      });
    },
  };
  const fallback = new MemoryEmailTransport({ name: "smtp-fallback" });

  await using mailer = createMailer({
    from: "no-reply@example.com",
    ownsTransport: true,
    transport: new FailoverEmailTransport({
      primary: brokenPrimary,
      fallback,
      onFailover: ({ from, to }) => console.warn(`[failover] ${from} -> ${to}`),
    }),
  });

  const result = await mailer.send({
    to: "ops@example.com",
    subject: "告警通知",
    text: "主通道 503 时已自动切换至备用通道。",
  });
  console.log("投递结果:", result.id, "备通道收件数:", fallback.size);
}
```

---

## 4. 可观测性扩展：`onBeforeSend`、`EmailObserver` 与 `EmailClock`

### 4.1 `onBeforeSend`：组合链路追踪与业务头

```ts
import type { EmailBeforeSendHook } from "@sunxjs/email";
import { emailTraceHook } from "@sunxjs/logger";

export function createTenantEmailHook(getTenantId: () => string | undefined): EmailBeforeSendHook {
  const traceHook = emailTraceHook();
  return (ctx) => {
    traceHook(ctx); // 注入 W3C traceparent 与 X-Request-Id
    const tenantId = getTenantId();
    if (tenantId && !ctx.headers["X-Tenant-Id"]) {
      ctx.headers["X-Tenant-Id"] = tenantId;
    }
    if (!ctx.headers["List-Unsubscribe"]) {
      ctx.headers["List-Unsubscribe"] = "<https://example.com/unsubscribe>";
      ctx.headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
  };
}
```

### 4.2 `EmailObserver`：零隐私指标上报（`observer` / `observers[]`）

每次 `send`、`sendBatch`、`verify`、`close` 完成后，`Mailer` 会分发冻结的 `EmailObservation`（**不包含任何收件人邮箱、主题或正文**）。观测器的同步抛错与异步拒绝均由 `Mailer` 独立隔离：

| `EmailObservation` 字段 | 类型 | 说明 |
|---|---|---|
| `operation` | `"send" \| "sendBatch" \| "verify" \| "close"` | 执行的操作名称 |
| `transport` | `string` | 底层传输器名称 |
| `outcome` | `"success" \| "error"` | 成功或失败分类 |
| `duration` | `number` | 操作总耗时（毫秒，基于 `clock.monotonicNow()`） |
| `recipientCount` | `number \| undefined` | `to + cc + bcc` 总人数（不含邮箱地址） |
| `messageCount` | `number \| undefined` | 涉及的邮件封数 |
| `error` | `unknown` | 失败时捕获的错误对象 |

除直接使用 [`@sunxjs/observability`](/ops/observability) 自动桥接外，也可自定义指标收集器：

```ts
import { EmailError, type EmailObserver } from "@sunxjs/email";

export function createMetricsObserver() {
  const stats = {
    sentMessages: 0,
    sentRecipients: 0,
    errorsByType: new Map<string, number>(),
    durations: [] as number[],
  };

  const observer: EmailObserver = {
    onOperation(obs) {
      stats.durations.push(obs.duration);
      if (obs.outcome === "success") {
        stats.sentMessages += obs.messageCount ?? 0;
        stats.sentRecipients += obs.recipientCount ?? 0;
        return;
      }
      const key = obs.error instanceof EmailError ? obs.error.name : "UnknownError";
      stats.errorsByType.set(key, (stats.errorsByType.get(key) ?? 0) + 1);
    },
  };

  return { observer, stats };
}
```

### 4.3 `EmailClock`：确定性重试测试

通过 `MailerOptions.clock` 注入伪造时钟（实现 `now()`、`monotonicNow()`、`sleep(ms, signal)`），即可在不到 1 毫秒内确定性断言每次退避延迟与 `AbortSignal` 取消行为（见 [契约测试](/infra/email/testing) 中的单测示例）。

---

## 5. 完整 7 类 `EmailError` 错误体系

调用方应使用 `instanceof` 与结构化属性分支处理，不要解析错误消息文本：

| 错误类 | 继承关系 | 附加属性 | 典型触发场景 | 建议处理策略 |
|---|---|---|---|---|
| `EmailError` | `Error` | `cause?` | 邮件模块全部错误的基类 | 兜底捕获子系统异常 |
| `EmailConfigurationError` | `EmailError` | `cause?` | 配置项非法、默认地址/重试参数非法、或 SMTP 缺少可选 peer `nodemailer` | 启动期修复配置或安装依赖，绝不重试 |
| `EmailValidationError` | `EmailError` | `cause?` | 地址非法、CRLF/NUL 注入、缺发件人/收件人/主题/正文、Base64 非法、附件超限 | 拦截非法输入；队列中转为 `UnrecoverableJobError` 直送 DLQ |
| `EmailTransportError` | `EmailError` | `transport`、`retryable`、`statusCode?`、`results?`、`cause?` | HTTP/SMTP/自定义传输失败、超时或取消；批量中途失败时 `results` 保留已成功快照 | 仅 `retryable === true` 时重试；批量场景检查 `results` 防止重复补发 |
| `EmailTemplateError` | `EmailError` | `template`、`cause?` | 模板未注册、渲染函数抛错、返回值非对象或 `subject` 非字符串 | 修复模板或入参，绝不盲目重试 |
| `EmailClosedError` | `EmailError` | `cause?` | 在已关闭的 `Mailer` 或传输器上调用 `send` / `sendBatch` / `sendTemplate` / `registerTemplate` / `verify` | 调整停机顺序：先停入口与队列，再关闭 `Mailer` |
| `EmailCapabilityError` | `EmailError` | `capability`、`transport`、`cause?` | 传输器未实现请求能力（如对 Resend / Webhook 调用 `verify()`） | 启动探针中捕获并按需跳过 |

---

## 下一步

- [契约测试](/infra/email/testing) — 使用 `@sunxjs/email/testing` 一行跑通自定义传输器全维度验收。
- 返回 [快速开始与模块配置](/infra/email/quick-start)。
