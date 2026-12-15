---
title: 自定义传输器、钩子与契约测试
---

# 自定义传输器、钩子与契约测试

除了内置的五大传输器，`@sunxjs/email` 把所有关键扩展面都设计成了极简、正交的接口契约：

| 扩展契约 | 作用 | 典型场景 |
|---|---|---|
| `EmailTransport` | 底层邮件投递通道 | 对接 Postmark / SendGrid / AWS SES、封装主备故障转移（Failover）或灰度分流 |
| `EmailBeforeSendHook` (`onBeforeSend`) | 发送前邮件头注入钩子 | 注入链路追踪头（`traceparent`/`X-Request-Id`）、租户标识或 `List-Unsubscribe` |
| `EmailObserver` (`observer` / `observers[]`) | 零隐私旁路观测器 | 上报 Prometheus / OpenTelemetry 指标、失败告警与延迟直方图 |
| `EmailClock` (`clock`) | 时钟与退避休眠抽象 | 在单测中 0 毫秒确定性验证指数退避与 `AbortSignal` 取消 |
| `verifyEmailTransportContract` (`@sunxjs/email/testing`) | 官方契约测试套件 | 一行断言验证任意自定义 `EmailTransport` 是否完全符合规范 |

---

## 1. `EmailTransport` 契约与 `NormalizedEmailMessage` 保证

实现自定义传输器只需要满足极简的 `EmailTransport` 接口：

```ts
export interface EmailTransport {
  readonly name: string;
  send(message: NormalizedEmailMessage): Promise<EmailSendResult>;
  sendBatch?(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]>;
  verify?(): Promise<void>;
  close?(): Promise<void> | void;
}
```

### `Mailer` 在调用你的传输器之前，已经替你做完了哪些工作？

写过邮件适配器的人都知道，最繁琐的是各种边界校验。在 `@sunxjs/email` 中，传给 `transport.send(message)` 的 `NormalizedEmailMessage` 是**已经完全校验并深度冻结的不可变对象**，你可以直接信任以下不变量：

- `message.from` 必然存在且已校验（`NormalizedEmailAddress`）；
- `message.to` 至少包含 1 个合法地址，`cc`、`bcc`、`replyTo` 均为冻结数组；
- `overrideTo` 重定向已经执行完毕（如开启重定向，原始收件人已写入 `X-Sunx-Original-*` 头）；
- `message.subject` 已去除首尾空白、非空且不含 `\r`/`\n`/`\0`；
- `message.text` 与 `message.html` 至少有一个非空；
- `message.attachments` 已通过 `maxAttachments` 与 `maxTotalAttachmentBytes` 校验，所有附件内容都是独立的 `Uint8Array`，`contentType` 已补全推断，`filename` 与 `cid` 已剔除控制字符；
- `message.headers` 已完成默认头 → 模板头 → 消息头 → `overrideTo` 头 → `onBeforeSend` 的完整合并与 CRLF/NUL 校验；
- `message.tags` 已去空白且安全校验完毕。

### 自定义传输器的四条核心约束

1. **正确分类 `EmailTransportError` 的 `retryable`**：遇到网络错误、请求超时、HTTP `408`/`429`/`5xx` 或 SMTP `4xx` 临时错误时，抛出 `new EmailTransportError(this.name, msg, { retryable: true, statusCode, cause })`，让 `Mailer` 自动触发指数退避重试；遇到 `4xx` 鉴权/参数错误或调用方 `AbortSignal` 取消时，务必设置 `retryable: false`。
2. **`EmailSendResult.transport` 必须等于 `this.name`**：并且 `accepted` 应包含已接收的收件人邮箱数组、`id` 为非空字符串。
3. **可选能力规范**：不支持 `verify()` 时直接省略该方法（或显式抛出 `new EmailCapabilityError("verify", this.name)`）；不支持原生批量时省略 `sendBatch()`，`Mailer` 会自动顺序回退。
4. **`close()` 必须幂等，且关闭后拒绝新请求**：若传输器持有连接池或后台句柄，多次调用 `close()` 不应报错，且关闭后再调用 `send()` / `verify()` 应抛出 `EmailClosedError`。在 `createMailer` / `EmailModule` 中如需交由 `Mailer` 托管关闭，请同时设置 `ownsTransport: true`。

---

## 2. 示例 1：实现第三方 HTTP API 传输器（`PostmarkEmailTransport`）

下面以 **Postmark HTTP API** 为例，编写一个可直接用于生产、零第三方依赖、完整支持 `send()`、原生批量 `sendBatch()`、`verify()`、`AbortSignal` 透传、超时控制与精准 `retryable` 分类的传输器（对接 SendGrid、Mailgun 或 AWS SES HTTP API 的写法完全一致）：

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

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface PostmarkEmailTransportOptions {
  /** Postmark Server API Token（必填）。 */
  readonly serverToken: string;
  /** API 基地址，默认 `"https://api.postmarkapp.com"`。 */
  readonly baseUrl?: string;
  /** Postmark Message Stream，默认 `"outbound"`。 */
  readonly messageStream?: string;
  /** 单次请求超时毫秒数，默认 `10000`。 */
  readonly timeoutMs?: number;
  /** 可注入自定义 `fetch`，便于离线单元测试。 */
  readonly fetch?: FetchLike;
  /** 自定义传输器名称，默认 `"postmark"`。 */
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
    ...msg.to.map((item) => item.address),
    ...msg.cc.map((item) => item.address),
    ...msg.bcc.map((item) => item.address),
  ]);
}

function encodeBase64(bytes: Uint8Array): string {
  // 零拷贝编码子视图，避免对大附件产生整块 Buffer 复制
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class PostmarkEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #messageStream: string;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;

  constructor(options: PostmarkEmailTransportOptions) {
    if (!options.serverToken || options.serverToken.trim().length === 0) {
      throw new EmailConfigurationError("PostmarkEmailTransport requires a non-empty serverToken.");
    }
    this.name = options.name?.trim() || "postmark";
    this.#token = options.serverToken.trim();
    this.#baseUrl = (options.baseUrl ?? "https://api.postmarkapp.com").replace(/\/+$/, "");
    this.#messageStream = options.messageStream ?? "outbound";
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    const signals = message.signal ? [message.signal] : [];
    const data = (await this.#request(
      "POST",
      "/email",
      this.#toPostmarkPayload(message),
      signals,
    )) as { MessageID?: string; ErrorCode?: number; Message?: string };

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
    if (messages.length === 0) {
      return Object.freeze([]);
    }

    const results: EmailSendResult[] = [];
    for (let offset = 0; offset < messages.length; offset += POSTMARK_BATCH_LIMIT) {
      const chunk = messages.slice(offset, offset + POSTMARK_BATCH_LIMIT);
      const signals = [...new Set(chunk.flatMap((m) => (m.signal ? [m.signal] : [])))];

      const items = (await this.#request(
        "POST",
        "/email/batch",
        chunk.map((m) => this.#toPostmarkPayload(m)),
        signals,
      )) as Array<{ MessageID?: string; ErrorCode?: number; Message?: string }>;

      if (!Array.isArray(items) || items.length !== chunk.length) {
        throw new EmailTransportError(
          this.name,
          "Postmark batch response length did not match request batch size.",
          { retryable: false },
        );
      }

      for (let i = 0; i < chunk.length; i++) {
        const entry = items[i]!;
        if (!entry.MessageID || (entry.ErrorCode !== undefined && entry.ErrorCode !== 0)) {
          throw new EmailTransportError(
            this.name,
            `Postmark batch item ${offset + i} failed: ${entry.Message ?? "missing MessageID"}`,
            { retryable: false },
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

  /** 通过 `GET /server` 校验 Server Token 与连通性。 */
  async verify(): Promise<void> {
    await this.#request("GET", "/server", undefined, []);
  }

  #toPostmarkPayload(message: NormalizedEmailMessage): Record<string, unknown> {
    const headers = Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value }));
    if (message.idempotencyKey) {
      headers.push({ Name: "X-Idempotency-Key", Value: message.idempotencyKey });
    }

    return {
      From: formatAddress(message.from),
      To: message.to.map(formatAddress).join(", "),
      ...(message.cc.length > 0 ? { Cc: message.cc.map(formatAddress).join(", ") } : {}),
      ...(message.bcc.length > 0 ? { Bcc: message.bcc.map(formatAddress).join(", ") } : {}),
      ...(message.replyTo.length > 0 ? { ReplyTo: message.replyTo.map(formatAddress).join(", ") } : {}),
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
      controller.abort(new Error(`Postmark API timed out after ${this.#timeoutMs}ms.`));
    }, this.#timeoutMs);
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
          `Postmark API timed out after ${this.#timeoutMs}ms.`,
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
        {
          retryable: isRetryableStatus(response.status),
          statusCode: response.status,
        },
      );
    }

    return response.json();
  }
}
```

挂载方式与内置传输器完全一致：

```ts
import { EmailModule } from "@sunxjs/email";
import { PostmarkEmailTransport } from "./postmark-transport.ts";

export const emailModule = EmailModule.forRoot({
  from: { name: "Sunx", address: "no-reply@example.com" },
  transport: new PostmarkEmailTransport({
    serverToken: process.env.POSTMARK_SERVER_TOKEN!,
    timeoutMs: 8_000,
  }),
  retry: { maxAttempts: 3, delayMs: 250, maxDelayMs: 2_000 },
});
```

---

## 3. 示例 2：组合扩展 — 多通道主备故障转移传输器（`FailoverEmailTransport`）

由于所有传输器都遵循同一个 `EmailTransport` 契约，你可以像搭积木一样编写**装饰器 / 组合传输器**。下面实现一个生产常用的 `FailoverEmailTransport`：

- 优先通过主通道发送（例如 `ResendEmailTransport`）；
- 当主通道抛出**可重试错误或 429/5xx 故障**（且请求未被 `AbortSignal` 取消）时，自动无缝切换至备用通道（例如 `SmtpEmailTransport` 或 `WebhookEmailTransport`）；
- 遇到 `4xx` 参数错误或鉴权配置错误时**绝不掩盖根因**，直接抛出；
- `close()` 具备幂等性，且自动释放两个子通道。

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
  /** 自定义是否触发故障转移的判定条件；默认对 retryable / 429 / 5xx 切换。 */
  readonly shouldFailover?: (error: unknown) => boolean;
  /** 发生切换时的告警回调（不含收件人隐私信息）。 */
  readonly onFailover?: (info: {
    readonly from: string;
    readonly to: string;
    readonly error: unknown;
  }) => void;
}

function defaultShouldFailover(error: unknown): boolean {
  if (error instanceof EmailTransportError) {
    if (error.retryable) return true;
    if (error.statusCode !== undefined && (error.statusCode === 429 || error.statusCode >= 500)) {
      return true;
    }
  }
  return false;
}

export class FailoverEmailTransport implements EmailTransport {
  readonly name: string;
  readonly #primary: EmailTransport;
  readonly #fallback: EmailTransport;
  readonly #shouldFailover: (error: unknown) => boolean;
  readonly #onFailover?: FailoverEmailTransportOptions["onFailover"];
  #closed = false;

  constructor(options: FailoverEmailTransportOptions) {
    this.name = options.name?.trim() || `failover(${options.primary.name}->${options.fallback.name})`;
    this.#primary = options.primary;
    this.#fallback = options.fallback;
    this.#shouldFailover = options.shouldFailover ?? defaultShouldFailover;
    this.#onFailover = options.onFailover;
  }

  async send(message: NormalizedEmailMessage): Promise<EmailSendResult> {
    this.#assertOpen();
    try {
      const result = await this.#primary.send(message);
      return this.#wrapResult(result);
    } catch (error) {
      if (message.signal?.aborted || !this.#shouldFailover(error)) {
        throw error;
      }
      this.#notifyFailover(error);
      const fallbackResult = await this.#fallback.send(message);
      return this.#wrapResult(fallbackResult);
    }
  }

  async sendBatch(messages: readonly NormalizedEmailMessage[]): Promise<readonly EmailSendResult[]> {
    this.#assertOpen();
    if (messages.length === 0) {
      return Object.freeze([]);
    }
    const results: EmailSendResult[] = [];
    for (const message of messages) {
      results.push(await this.send(message));
    }
    return Object.freeze(results);
  }

  async verify(): Promise<void> {
    this.#assertOpen();
    // 只要主通道或备用通道至少一个可用，即可通过健康校验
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
    // 保持 EmailSendResult.transport === this.name，满足官方契约测试要求
    return Object.freeze({
      ...result,
      transport: this.name,
      response: {
        delegatedTransport: result.transport,
        raw: result.response,
      },
    });
  }

  #notifyFailover(error: unknown): void {
    try {
      this.#onFailover?.({
        from: this.#primary.name,
        to: this.#fallback.name,
        error,
      });
    } catch {
      // 隔离告警回调异常，不影响备用通道发信
    }
  }
}

// --- 可直接运行的故障转移验证 ---
if (import.meta.main) {
  const brokenPrimary: EmailTransport = {
    name: "resend-primary",
    async send() {
      throw new EmailTransportError("resend-primary", "Upstream service unavailable", {
        retryable: true,
        statusCode: 503,
      });
    },
  };

  const smtpFallback = new MemoryEmailTransport({ name: "smtp-fallback" });

  await using mailer = createMailer({
    from: "no-reply@example.com",
    ownsTransport: true,
    transport: new FailoverEmailTransport({
      primary: brokenPrimary,
      fallback: smtpFallback,
      onFailover: ({ from, to }) => console.warn(`[failover] ${from} 异常，已自动切换至 ${to}`),
    }),
  });

  const result = await mailer.send({
    to: "ops@example.com",
    subject: "告警通知",
    text: "即使主通道返回 503，该邮件仍可通过备用通道准时送达。",
  });

  console.log("最终投递结果:", {
    id: result.id,
    transport: result.transport,
    actualChannel: (result.response as { delegatedTransport: string }).delegatedTransport,
    fallbackOutboxSize: smtpFallback.size,
  });
}
```

---

## 4. 示例 3：自定义 `onBeforeSend` 钩子、`EmailObserver` 与 `EmailClock`

### 4.1 `onBeforeSend`：注入租户头、退订头与链路追踪

`onBeforeSend` 在消息规范化完成后、发往底层传输器之前同步执行，接收 `{ headers, to, subject }`：

- **自动安全兜底**：你向 `message.headers` 写入的任何新头，发送前都会再次经过 RFC 5322 头名校验与 CRLF/NUL 头注入检测（若注入非法字符立即抛出 `EmailValidationError`）。
- **异常隔离**：钩子自身如果抛出运行时异常，会被 `Mailer` 捕获并记录告警，随后**回退为原始邮件头继续发信**，绝不因旁路逻辑故障阻断业务邮件。
- **内置生态钩子**：可直接组合 [`@sunxjs/logger`](/ops/logger) 提供的 `emailTraceHook()`，从 `AsyncLocalStorage` 自动读取并注入 `traceparent` 与 `X-Request-Id`。

```ts
import { type EmailBeforeSendHook } from "@sunxjs/email";
import { emailTraceHook } from "@sunxjs/logger";

export function createTenantEmailHook(getTenantId: () => string | undefined): EmailBeforeSendHook {
  const traceHook = emailTraceHook();

  return (ctx) => {
    // 1. 注入 W3C traceparent 与 X-Request-Id（不覆盖调用方显式指定的头）
    traceHook(ctx);

    // 2. 注入当前租户标识
    const tenantId = getTenantId();
    if (tenantId && !ctx.headers["X-Tenant-Id"]) {
      ctx.headers["X-Tenant-Id"] = tenantId;
    }

    // 3. 为营销/订阅类邮件自动补齐 RFC 8058 一键退订头
    if (!ctx.headers["List-Unsubscribe"]) {
      ctx.headers["List-Unsubscribe"] = "<https://example.com/unsubscribe>";
      ctx.headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
  };
}
```

### 4.2 `EmailObserver`：零隐私指标采集（`observer` / `observers[]`）

每次 `send`、`sendBatch`、`verify`、`close` 操作结束后，`Mailer` 会向 `observer` 与 `observers[]` 中的所有观测器分发一份冻结的 `EmailObservation`：

```ts
export interface EmailObservation {
  readonly operation: "send" | "sendBatch" | "verify" | "close";
  readonly transport: string;
  readonly outcome: "success" | "error";
  readonly durationMs: number;
  readonly recipientCount?: number; // to + cc + bcc 总数，不含任何邮箱地址
  readonly messageCount?: number;
  readonly error?: unknown;
}
```

观测快照**绝不暴露收件人邮箱、主题或正文**，天生符合零 PII 指标规范；观测器的同步抛错与异步拒绝均由 `Mailer` 独立隔离。除了使用 [`@sunxjs/observability`](/ops/observability) 内置的 `emailTelemetry(telemetry)`，你也可以快速编写自己的指标收集器：

```ts
import { EmailError, type EmailObserver } from "@sunxjs/email";

export function createMetricsObserver() {
  const stats = {
    sentMessages: 0,
    sentRecipients: 0,
    errorsByType: new Map<string, number>(),
    latenciesMs: [] as number[],
  };

  const observer: EmailObserver = {
    onOperation(obs) {
      stats.latenciesMs.push(obs.durationMs);

      if (obs.outcome === "success") {
        stats.sentMessages += obs.messageCount ?? 0;
        stats.sentRecipients += obs.recipientCount ?? 0;
        return;
      }

      const errorType = obs.error instanceof EmailError ? obs.error.name : "UnknownError";
      stats.errorsByType.set(errorType, (stats.errorsByType.get(errorType) ?? 0) + 1);
    },
  };

  return { observer, stats };
}
```

### 4.3 `EmailClock`：1 毫秒内确定性验证重试退避与取消

真实定时器会让重试单测变慢且容易在 CI 上抖动。通过 `MailerOptions.clock` 注入伪造 `EmailClock`，你可以在不到 1 毫秒内精确断言每次退避延迟与 `AbortSignal` 取消行为：

```ts
// retry-clock.test.ts — 运行命令：bun test retry-clock.test.ts
import { describe, expect, test } from "bun:test";
import {
  createMailer,
  EmailTransportError,
  type EmailClock,
  type EmailTransport,
} from "@sunxjs/email";

function createFakeClock() {
  let monotonic = 0;
  const sleptMs: number[] = [];

  const clock: EmailClock = {
    now: () => 1_700_000_000_000 + monotonic,
    monotonicNow: () => monotonic,
    async sleep(ms: number, signal?: AbortSignal) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Aborted");
      }
      sleptMs.push(ms);
      monotonic += ms;
    },
  };

  return { clock, sleptMs };
}

describe("确定性指数退避重试", () => {
  test("按 200ms -> 400ms 精确退避并在第 3 次成功", async () => {
    const { clock, sleptMs } = createFakeClock();
    let attempts = 0;

    const flakyTransport: EmailTransport = {
      name: "flaky-http",
      async send(message) {
        attempts++;
        if (attempts < 3) {
          throw new EmailTransportError("flaky-http", "Rate limited", {
            retryable: true,
            statusCode: 429,
          });
        }
        return {
          id: "msg_ok_3",
          transport: "flaky-http",
          accepted: message.to.map((item) => item.address),
        };
      },
    };

    const mailer = createMailer({
      from: "no-reply@example.com",
      transport: flakyTransport,
      clock,
      retry: { maxAttempts: 3, delayMs: 200, maxDelayMs: 2_000, jitter: false },
    });

    const result = await mailer.send({
      to: "user@example.com",
      subject: "Retry demo",
      text: "Hello",
    });

    expect(result.id).toBe("msg_ok_3");
    expect(attempts).toBe(3);
    expect(sleptMs).toEqual([200, 400]);
  });
});
```

---

## 5. 官方契约测试套件（`@sunxjs/email/testing`）

只要实现了自己的 `EmailTransport`，强烈建议在测试中直接接入 `@sunxjs/email/testing` 导出的 `verifyEmailTransportContract(transport, options)`。它不依赖特定测试框架，一次运行即可自动校验 **6 大核心维度**：

1. **基础形态**：`name` 非空字符串、`send()` 可调用；
2. **单封全字段发送**：`text` + `html` + 自定义 `headers` + `tags` + `idempotencyKey`，校验返回的 `id`、`transport === transport.name` 与 `accepted`；
3. **多收件人场景**：`to` 数组 + `cc` + `bcc` + `replyTo`；
4. **附件与内联图片**：UTF-8 文本附件 + 二进制 `cid:` 内联图片附件；
5. **可选 `sendBatch()`**：空数组 `[]` 返回空数组，以及多封批量发送结果对齐；
6. **可选 `verify()` 与幂等 `close()`**：`verify: undefined` 时自动探测（抛出 `EmailCapabilityError` 视为合规）；`close: true` 时连续两次调用 `close()` 验证幂等性。

### `EmailTransportContractOptions` 选项

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `from` | `EmailAddressInput` | `{ name: "Sunx Contract", address: "sender@example.com" }` | 契约用例使用的发件人 |
| `to` | `EmailAddressInput` | `"recipient@example.com"` | 契约用例使用的主收件人 |
| `sendBatch` | `boolean` | `typeof transport.sendBatch === "function"` | 是否验证原生 `sendBatch()` |
| `verify` | `boolean` | `undefined`（自动探测） | `true` 强制校验通过；`false` 跳过；省略时允许抛出 `EmailCapabilityError` |
| `close` | `boolean` | `false` | 设为 `true` 时连续两次调用 `close()` 校验幂等性 |

### 完整 `bun test` 契约测试示例

下面用 `bun test` 同时对前文的 `PostmarkEmailTransport`（注入离线 Mock `fetch`）和 `FailoverEmailTransport` 执行官方契约校验：

```ts
// custom-transports.contract.test.ts — 运行命令：bun test custom-transports.contract.test.ts
import { describe, test } from "bun:test";
import { MemoryEmailTransport } from "@sunxjs/email";
import { verifyEmailTransportContract } from "@sunxjs/email/testing";
import { FailoverEmailTransport } from "./failover-transport.ts";
import { PostmarkEmailTransport, type FetchLike } from "./postmark-transport.ts";

function createMockPostmarkFetch(): FetchLike {
  let seq = 0;
  return async (input, init) => {
    const url = String(input);

    if (url.endsWith("/server")) {
      return Response.json({ ID: 1, Name: "Sunx Test Server" });
    }

    if (url.endsWith("/email/batch")) {
      const items = JSON.parse(String(init?.body ?? "[]")) as unknown[];
      return Response.json(
        items.map(() => ({
          MessageID: `pm_batch_${++seq}`,
          ErrorCode: 0,
          Message: "OK",
        })),
      );
    }

    if (url.endsWith("/email")) {
      return Response.json({
        MessageID: `pm_single_${++seq}`,
        ErrorCode: 0,
        Message: "OK",
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

describe("自定义 EmailTransport 官方契约验证", () => {
  test("PostmarkEmailTransport 满足完整发送、批量与 verify 契约", async () => {
    const transport = new PostmarkEmailTransport({
      serverToken: "pm-test-token",
      fetch: createMockPostmarkFetch(),
    });

    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: false,
    });
  });

  test("FailoverEmailTransport 满足发送、批量、verify 与幂等 close 契约", async () => {
    const transport = new FailoverEmailTransport({
      primary: new MemoryEmailTransport({ name: "primary-mem" }),
      fallback: new MemoryEmailTransport({ name: "fallback-mem" }),
    });

    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: true,
    });
  });
});
```

---

## 返回导航

- [架构与快速上手](./)
- [模板系统、安全防护与异步削峰](./templates-and-safety)
