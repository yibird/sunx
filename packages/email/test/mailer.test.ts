import { describe, expect, test } from "bun:test";
import {
  createApp,
  createLogger,
  createToken,
  defineModule,
  Injectable,
  type LogContext,
  type Logger,
  type OnModuleInit,
} from "@sunxjs/core";
import {
  createMailer,
  EmailCapabilityError,
  EmailClosedError,
  EmailConfigurationError,
  EmailModule,
  EmailTemplateError,
  EmailTransportError,
  EmailValidationError,
  escapeHtml,
  LogEmailTransport,
  Mailer,
  MemoryEmailTransport,
  type EmailClock,
  type EmailObservation,
  type EmailTransport,
} from "../index.ts";

import { WebhookEmailTransport } from "../src/transports/webhook.ts";

function createFakeClock(): {
  readonly clock: EmailClock;
  readonly sleeps: number[];
  advance(ms: number): void;
} {
  let now = 1_700_000_000_000;
  let mono = 100;
  const sleeps: number[] = [];
  const clock: EmailClock = {
    now: () => now,
    monotonicNow: () => mono,
    async sleep(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("aborted");
      }
      sleeps.push(ms);
      now += ms;
      mono += ms;
    },
  };
  return {
    clock,
    sleeps,
    advance(ms: number) {
      now += ms;
      mono += ms;
    },
  };
}

function createRecordingLogger(): {
  readonly logger: Logger;
  readonly entries: Array<{
    level: string;
    message: string;
    context?: LogContext;
    error?: unknown;
  }>;
  readonly childCalls: LogContext[];
} {
  const entries: Array<{ level: string; message: string; context?: LogContext; error?: unknown }> =
    [];
  const childCalls: LogContext[] = [];
  const make = (base: LogContext = {}): Logger => ({
    level: "debug",
    debug(message, context) {
      entries.push({ level: "debug", message, context: { ...base, ...context } });
    },
    info(message, context) {
      entries.push({ level: "info", message, context: { ...base, ...context } });
    },
    warn(message, context) {
      entries.push({ level: "warn", message, context: { ...base, ...context } });
    },
    error(message, error, context) {
      entries.push({ level: "error", message, error, context: { ...base, ...context } });
    },
    child(bindings) {
      childCalls.push(bindings);
      return make({ ...base, ...bindings });
    },
  });
  return { logger: make(), entries, childCalls };
}

describe("Mailer configuration, send, sendBatch, and templates", () => {
  test("createMailer defaults to owned MemoryEmailTransport and validates options eagerly", async () => {
    const mailer = createMailer({
      from: { name: "Sunx", address: "no-reply@example.com" },
      replyTo: "support@example.com",
      headers: { "X-App": "sunx" },
    });
    expect(mailer.transportName).toBe("memory");
    expect(mailer.closed).toBe(false);

    const result = await mailer.send({
      to: "ada@example.com",
      subject: "Hello",
      text: "World",
    });
    expect(result.transport).toBe("memory");
    expect(result.accepted).toEqual(["ada@example.com"]);
    await mailer.close();
    expect(mailer.closed).toBe(true);

    // 校验各种非法配置均立即抛出 EmailConfigurationError
    const badOptions: unknown[] = [
      null,
      [],
      { defaults: { from: "noreply@example.com" } },
      { transport: {} },
      { transport: { name: "" } },
      { transport: { name: "x" } },
      { transport: { name: "x", send: async () => ({}), sendBatch: "no" } },
      { transport: { name: "x", send: async () => ({}), verify: "no" } },
      { transport: { name: "x", send: async () => ({}), close: "no" } },
      { ownsTransport: "yes" },
      { from: "not-an-email" },
      { replyTo: ["bad-email"] },
      { headers: { "X-Bad": "val\r\n" } },
      { overrideTo: [] },
      { overrideTo: "bad-email" },
      { maxAttachments: 0 },
      { maxTotalAttachmentBytes: -1 },
      { retry: "invalid" },
      { retry: { maxAttempts: 0 } },
      { retry: { delay: -10 } },
      { retry: { delay: 1000, maxDelay: 500 } },
      { retry: { jitter: "yes" } },
      { templates: [] },
      { templates: { "": () => ({ subject: "a" }) } },
      { templates: { broken: "not-a-fn" } },
      { observer: null },
      { observer: [] },
      { observer: { onOperation: 123 } },
      { observers: "not-array" },
      { observers: [null] },
      { observers: [[]] },
      { observers: [{ onOperation: 123 }] },
      { onBeforeSend: "not-a-fn" },
      { clock: {} },
    ];

    for (const opt of badOptions) {
      let caught: unknown;
      try {
        createMailer(opt as never);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmailConfigurationError);
      expect((caught as EmailConfigurationError).name).toBe("EmailConfigurationError");
    }
  });

  test("sendBatch uses native sendBatch when available and falls back sequentially when absent", async () => {
    const memory = new MemoryEmailTransport();
    const nativeMailer = createMailer({
      transport: memory,
      from: "no-reply@example.com",
    });

    expect(await nativeMailer.sendBatch([])).toEqual([]);
    const nativeResults = await nativeMailer.sendBatch([
      { to: "a@example.com", subject: "S1", text: "B1" },
      { to: "b@example.com", subject: "S2", html: "<p>B2</p>" },
    ]);
    expect(nativeResults).toHaveLength(2);
    expect(memory.size).toBe(2);

    // 批量全量预校验：第 2 封非法时不得发送第 1 封
    memory.clear();
    await expect(
      nativeMailer.sendBatch([
        { to: "a@example.com", subject: "Valid", text: "ok" },
        { to: "bad-email", subject: "Invalid", text: "no" },
      ]),
    ).rejects.toThrow(EmailValidationError);
    expect(memory.size).toBe(0);

    await expect(nativeMailer.sendBatch("not-array" as never)).rejects.toThrow(
      EmailValidationError,
    );

    // 无原生 sendBatch 的传输器自动顺序回退
    const received: string[] = [];
    const singleOnlyTransport: EmailTransport = {
      name: "single-only",
      async send(msg) {
        received.push(msg.subject);
        return {
          id: `id-${received.length}`,
          transport: "single-only",
          accepted: [msg.to[0]!.address],
        };
      },
    };
    const fallbackMailer = createMailer({
      transport: singleOnlyTransport,
      from: "no-reply@example.com",
    });
    const fallbackResults = await fallbackMailer.sendBatch([
      { to: "a@example.com", subject: "First", text: "1" },
      { to: "b@example.com", subject: "Second", text: "2" },
    ]);
    expect(received).toEqual(["First", "Second"]);
    expect(fallbackResults.map((r) => r.id)).toEqual(["id-1", "id-2"]);
  });

  test("registerTemplate, hasTemplate, sendTemplate, and escapeHtml work and wrap template errors", async () => {
    expect(escapeHtml("<script>alert(\"x\") & 'y'</script>")).toBe(
      "&lt;script&gt;alert(&quot;x&quot;) &amp; &#x27;y&#x27;&lt;/script&gt;",
    );

    const memory = new MemoryEmailTransport();
    const typedMailer = createMailer({
      transport: memory,
      from: "no-reply@example.com",
      templates: {
        welcome: (data: { name: string }) => ({
          subject: `Welcome ${data.name}`,
          text: `Hello ${data.name}`,
        }),
      },
    });
    await typedMailer.sendTemplate("welcome", { name: "Grace" }, { to: "grace@example.com" });
    expect(memory.last()!.message.subject).toBe("Welcome Grace");
    memory.clear();

    const mailer = createMailer<Record<string, (data: any) => any>>({
      transport: memory,
      from: "no-reply@example.com",
      headers: { "X-Default": "from-default", "X-Shared": "from-default" },
      templates: {
        welcome: (data: { name: string }) => ({
          subject: `Welcome ${data.name}`,
          text: `Hello ${data.name}`,
          html: `<p>Hello ${escapeHtml(data.name)}</p>`,
          headers: { "X-Template": "welcome", "X-Shared": "from-template" },
        }),
      },
    });

    expect(mailer.hasTemplate("welcome")).toBe(true);
    expect(mailer.hasTemplate("missing")).toBe(false);
    expect(mailer.hasTemplate(123 as never)).toBe(false);

    mailer.registerTemplate("asyncTpl", async (data: { code: string }) => ({
      subject: "Verification",
      text: `Code: ${data.code}`,
    }));
    expect(mailer.hasTemplate("asyncTpl")).toBe(true);

    // 验证 sendTemplate 不重复规范化 message.headers（getter 仅在 normalizeMessage 读取一次）
    let headerReads = 0;
    const messageHeaders: Record<string, string> = {};
    Object.defineProperty(messageHeaders, "x-shared", {
      enumerable: true,
      get() {
        headerReads++;
        return "from-message";
      },
    });

    await mailer.sendTemplate(
      "welcome",
      { name: "<b>Ada</b>" },
      {
        to: "ada@example.com",
        subject: "Custom Subject Override",
        text: "Custom text override",
        html: "<p>Custom html override</p>",
        headers: messageHeaders,
      },
    );
    const sentWelcome = memory.last()!.message;
    expect(sentWelcome.subject).toBe("Custom Subject Override");
    expect(sentWelcome.text).toBe("Custom text override");
    expect(sentWelcome.html).toBe("<p>Custom html override</p>");
    expect(sentWelcome.headers["X-Default"]).toBe("from-default");
    expect(sentWelcome.headers["X-Template"]).toBe("welcome");
    expect(sentWelcome.headers["x-shared"]).toBe("from-message");
    expect(headerReads).toBe(1);

    // 验证模板渲染本身覆盖正文且保留 HTML 转义
    await mailer.sendTemplate("welcome", { name: "<b>Ada</b>" }, { to: "ada@example.com" });
    expect(memory.last()!.message.html).toBe("<p>Hello &lt;b&gt;Ada&lt;/b&gt;</p>");
    expect(memory.last()!.message.headers["X-Shared"]).toBe("from-template");

    // 模板返回非法 CRLF 头仍被拒绝
    mailer.registerTemplate("badHeader", () => ({
      subject: "Bad",
      text: "body",
      headers: { "X-Bad": "val\r\nInjected: 1" },
    }));
    await expect(mailer.sendTemplate("badHeader", {}, { to: "ada@example.com" })).rejects.toThrow(
      EmailValidationError,
    );

    await mailer.sendTemplate("asyncTpl", { code: "9988" }, { to: "bob@example.com" });
    expect(memory.last()!.message.text).toBe("Code: 9988");

    // 未注册模板 -> EmailTemplateError
    let unknownErr: unknown;
    try {
      await mailer.sendTemplate("doesNotExist", {}, { to: "a@example.com" });
    } catch (err) {
      unknownErr = err;
    }
    expect(unknownErr).toBeInstanceOf(EmailTemplateError);
    expect((unknownErr as EmailTemplateError).name).toBe("EmailTemplateError");
    expect((unknownErr as EmailTemplateError).template).toBe("doesNotExist");

    // 渲染抛错 -> EmailTemplateError 保留 cause
    const rootBoom = new Error("template boom");
    mailer.registerTemplate("boom", () => {
      throw rootBoom;
    });
    let boomErr: unknown;
    try {
      await mailer.sendTemplate("boom", {}, { to: "a@example.com" });
    } catch (err) {
      boomErr = err;
    }
    expect(boomErr).toBeInstanceOf(EmailTemplateError);
    expect((boomErr as EmailTemplateError).cause).toBe(rootBoom);

    // 渲染直接抛出 EmailTemplateError 时原样透传
    const customTplErr = new EmailTemplateError("direct", "direct template failure");
    mailer.registerTemplate("direct", () => {
      throw customTplErr;
    });
    await expect(mailer.sendTemplate("direct", {}, { to: "a@example.com" })).rejects.toBe(
      customTplErr,
    );

    // 返回非对象或缺少字符串 subject -> EmailTemplateError
    mailer.registerTemplate("badReturn", (() => null) as never);
    await expect(mailer.sendTemplate("badReturn", {}, { to: "a@example.com" })).rejects.toThrow(
      EmailTemplateError,
    );

    mailer.registerTemplate("badSubject", (() => ({ subject: 123, text: "x" })) as never);
    await expect(mailer.sendTemplate("badSubject", {}, { to: "a@example.com" })).rejects.toThrow(
      EmailTemplateError,
    );

    await expect(mailer.sendTemplate("welcome", { name: "A" }, null as never)).rejects.toThrow(
      EmailValidationError,
    );
  });
});

describe("Mailer retry, AbortSignal, verify, observer, and lifecycle", () => {
  test("retries only retryable EmailTransportError with exponential backoff and cap", async () => {
    const fake = createFakeClock();
    const { logger, entries } = createRecordingLogger();
    let attempts = 0;

    const flakyTransport: EmailTransport = {
      name: "flaky",
      async send(msg) {
        attempts++;
        if (attempts < 4) {
          throw new EmailTransportError("flaky", `rate limited #${attempts}`, {
            retryable: true,
            statusCode: 429,
          });
        }
        return { id: "ok-after-retry", transport: "flaky", accepted: [msg.to[0]!.address] };
      },
    };

    const mailer = createMailer({
      transport: flakyTransport,
      from: "no-reply@example.com",
      retry: { maxAttempts: 4, delay: 100, maxDelay: 250, jitter: false },
      clock: fake.clock,
      logger,
    });

    const result = await mailer.send({ to: "u@example.com", subject: "Retry", text: "Hi" });
    expect(result.id).toBe("ok-after-retry");
    expect(attempts).toBe(4);
    // 100 -> 200 -> capped at 250
    expect(fake.sleeps).toEqual([100, 200, 250]);
    expect(entries.filter((e) => e.context?.event === "email.retrying")).toHaveLength(3);
    expect(entries.some((e) => e.context?.event === "email.sent")).toBe(true);
    // 确保日志上下文不泄露收件人邮箱地址
    expect(JSON.stringify(entries)).not.toContain("u@example.com");
  });

  test("jitter stays bounded in [0.5x, 1.0x] and delay=0 skips positive wait", async () => {
    const fake = createFakeClock();
    let calls = 0;
    const transport: EmailTransport = {
      name: "jitter",
      async send(msg) {
        calls++;
        if (calls < 3) {
          throw new EmailTransportError("jitter", "temp", { retryable: true });
        }
        return { id: "done", transport: "jitter", accepted: [msg.to[0]!.address] };
      },
    };

    const mailer = createMailer({
      transport,
      from: "no-reply@example.com",
      retry: { maxAttempts: 3, delay: 200, maxDelay: 1000, jitter: true },
      clock: fake.clock,
    });

    await mailer.send({ to: "u@example.com", subject: "Jitter", text: "Hi" });
    expect(fake.sleeps).toHaveLength(2);
    expect(fake.sleeps[0]!).toBeGreaterThanOrEqual(100);
    expect(fake.sleeps[0]!).toBeLessThanOrEqual(200);
    expect(fake.sleeps[1]!).toBeGreaterThanOrEqual(200);
    expect(fake.sleeps[1]!).toBeLessThanOrEqual(400);

    // delay: 0 分支
    const zeroFake = createFakeClock();
    let zeroCalls = 0;
    const zeroMailer = createMailer({
      transport: {
        name: "zero",
        async send(msg) {
          zeroCalls++;
          if (zeroCalls === 1) throw new EmailTransportError("zero", "temp", { retryable: true });
          return { id: "z", transport: "zero", accepted: [msg.to[0]!.address] };
        },
      },
      from: "no-reply@example.com",
      retry: { maxAttempts: 2, delay: 0, maxDelay: 0, jitter: true },
      clock: zeroFake.clock,
    });
    await zeroMailer.send({ to: "u@example.com", subject: "Zero", text: "Hi" });
    expect(zeroFake.sleeps).toEqual([0]);
  });

  test("does NOT retry non-retryable EmailTransportError or raw transport errors", async () => {
    const fake = createFakeClock();
    let nonRetryableCalls = 0;
    const nonRetryableMailer = createMailer({
      transport: {
        name: "hard-fail",
        async send() {
          nonRetryableCalls++;
          throw new EmailTransportError("hard-fail", "invalid recipient", {
            retryable: false,
            statusCode: 400,
          });
        },
      },
      from: "no-reply@example.com",
      retry: { maxAttempts: 4, delay: 50, jitter: false },
      clock: fake.clock,
    });

    await expect(
      nonRetryableMailer.send({ to: "u@example.com", subject: "Fail", text: "Hi" }),
    ).rejects.toThrow(EmailTransportError);
    expect(nonRetryableCalls).toBe(1);
    expect(fake.sleeps).toEqual([]);

    // 底层抛普通 Error 包装为 retryable: false 且不重试
    let rawCalls = 0;
    const rawCause = new Error("unexpected socket crash");
    const rawMailer = createMailer({
      transport: {
        name: "raw",
        async send() {
          rawCalls++;
          throw rawCause;
        },
      },
      from: "no-reply@example.com",
      retry: { maxAttempts: 3, delay: 50, jitter: false },
      clock: fake.clock,
    });

    let caught: unknown;
    try {
      await rawMailer.send({ to: "u@example.com", subject: "Raw", text: "Hi" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EmailTransportError);
    expect((caught as EmailTransportError).retryable).toBe(false);
    expect((caught as EmailTransportError).cause).toBe(rawCause);
    expect(rawCalls).toBe(1);
  });

  test("AbortSignal cancels before send and interrupts retry backoff cleanly", async () => {
    // 1. 发送前已中止
    const preAborted = new AbortController();
    preAborted.abort(new Error("user cancelled"));
    let sendCount = 0;
    const preMailer = createMailer({
      transport: {
        name: "abort-test",
        async send() {
          sendCount++;
          return { id: "never", transport: "abort-test", accepted: [] };
        },
      },
      from: "no-reply@example.com",
      retry: { maxAttempts: 3, delay: 100, jitter: false },
    });
    await expect(
      preMailer.send({
        to: "u@example.com",
        subject: "Aborted",
        text: "Hi",
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(EmailTransportError);
    expect(sendCount).toBe(0);

    // 2. 重试退避期间中止（覆盖默认 systemEmailClock.sleep 的 AbortSignal 分支）
    const controller = new AbortController();
    let attempts = 0;
    const retryMailer = createMailer({
      transport: {
        name: "abort-during-sleep",
        async send() {
          attempts++;
          throw new EmailTransportError("abort-during-sleep", "try later", { retryable: true });
        },
      },
      from: "no-reply@example.com",
      retry: { maxAttempts: 5, delay: 5_000, maxDelay: 5_000, jitter: false },
    });

    setTimeout(() => controller.abort(new Error("stop retrying")), 20);
    let abortErr: unknown;
    try {
      await retryMailer.send({
        to: "u@example.com",
        subject: "Cancel retry",
        text: "Hi",
        signal: controller.signal,
      });
    } catch (err) {
      abortErr = err;
    }
    expect(abortErr).toBeInstanceOf(EmailTransportError);
    expect((abortErr as EmailTransportError).retryable).toBe(false);
    expect(attempts).toBe(1);

    // 3. sendBatch 组合多条消息的 AbortSignal 并中止重试
    const batchAbort1 = new AbortController();
    const batchAbort2 = new AbortController();
    let batchAttempts = 0;
    const batchMailer = createMailer({
      transport: {
        name: "batch-abort",
        async send(msg) {
          return { id: "s", transport: "batch-abort", accepted: [msg.to[0]!.address] };
        },
        async sendBatch() {
          batchAttempts++;
          throw new EmailTransportError("batch-abort", "429", { retryable: true });
        },
      },
      from: "no-reply@example.com",
      retry: { maxAttempts: 3, delay: 5_000, maxDelay: 5_000, jitter: false },
    });

    setTimeout(() => batchAbort2.abort(new Error("batch cancelled")), 20);
    await expect(
      batchMailer.sendBatch([
        { to: "a@example.com", subject: "A", text: "1", signal: batchAbort1.signal },
        { to: "b@example.com", subject: "B", text: "2", signal: batchAbort2.signal },
      ]),
    ).rejects.toThrow(EmailTransportError);
    expect(batchAttempts).toBe(1);
  });

  test("verify() delegates to transport, wraps failures, and throws EmailCapabilityError when unsupported", async () => {
    let verified = false;
    const verifiableMailer = createMailer({
      transport: {
        name: "ok-verify",
        async send(msg) {
          return { id: "1", transport: "ok-verify", accepted: [msg.to[0]!.address] };
        },
        async verify() {
          verified = true;
        },
      },
    });
    await verifiableMailer.verify();
    expect(verified).toBe(true);

    // verify 抛出普通错误被包装为 EmailTransportError
    const failingVerifyMailer = createMailer({
      transport: {
        name: "bad-verify",
        async send(msg) {
          return { id: "1", transport: "bad-verify", accepted: [msg.to[0]!.address] };
        },
        async verify() {
          throw new Error("auth refused");
        },
      },
    });
    await expect(failingVerifyMailer.verify()).rejects.toThrow(EmailTransportError);

    // 无 verify 方法抛出 EmailCapabilityError
    const noVerifyMailer = createMailer({
      transport: {
        name: "no-verify",
        async send(msg) {
          return { id: "1", transport: "no-verify", accepted: [msg.to[0]!.address] };
        },
      },
    });
    let capErr: unknown;
    try {
      await noVerifyMailer.verify();
    } catch (err) {
      capErr = err;
    }
    expect(capErr).toBeInstanceOf(EmailCapabilityError);
    expect((capErr as EmailCapabilityError).name).toBe("EmailCapabilityError");
    expect((capErr as EmailCapabilityError).capability).toBe("verify");
    expect((capErr as EmailCapabilityError).transport).toBe("no-verify");
  });

  test("EmailObserver and Logger errors (sync & async) are isolated and never leak recipient PII", async () => {
    const observations: EmailObservation[] = [];
    const memory = new MemoryEmailTransport();

    // 正常记录观测事件
    const observedMailer = createMailer({
      transport: memory,
      from: "no-reply@example.com",
      observer: {
        onOperation(obs) {
          observations.push(obs);
        },
      },
    });
    await observedMailer.send({
      to: ["a@example.com", "b@example.com"],
      cc: ["c@example.com"],
      subject: "Hello",
      text: "World",
    });
    await observedMailer.sendBatch([{ to: "d@example.com", subject: "Batch", text: "ok" }]);
    observedMailer.registerTemplate("obs", () => ({ subject: "Obs", text: "body" }));
    await observedMailer.sendTemplate("obs", {}, { to: "e@example.com" });
    await expect(
      observedMailer.send({ to: "bad-email", subject: "Fail", text: "no" }),
    ).rejects.toThrow(EmailValidationError);
    await observedMailer.verify();
    await observedMailer.close();

    expect(observations.map((o) => `${o.operation}:${o.outcome}`)).toEqual([
      "send:success",
      "sendBatch:success",
      "send:success",
      "send:error",
      "verify:success",
      "close:success",
    ]);
    expect(observations[0]?.recipientCount).toBe(3);
    expect(observations[0]?.messageCount).toBe(1);
    expect(observations[1]?.messageCount).toBe(1);
    expect(Object.isFrozen(observations[0])).toBe(true);
    expect(JSON.stringify(observations)).not.toContain("a@example.com");

    // 真实 systemEmailClock 短暂退避后重试成功，且定时器调用 unref()
    let realAttempts = 0;
    let sleepUnrefCount = 0;
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        sleepUnrefCount++;
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout;

    try {
      const realRetryMailer = createMailer({
        transport: {
          name: "real-clock",
          async send(msg) {
            realAttempts++;
            if (realAttempts === 1) {
              throw new EmailTransportError("real-clock", "retry once", { retryable: true });
            }
            return { id: "real-ok", transport: "real-clock", accepted: [msg.to[0]!.address] };
          },
        },
        from: "no-reply@example.com",
        retry: { maxAttempts: 2, delay: 5, maxDelay: 20, jitter: false },
      });
      const realRes = await realRetryMailer.send({
        to: "u@example.com",
        subject: "Real",
        text: "Hi",
      });
      expect(realRes.id).toBe("real-ok");
      expect(realAttempts).toBe(2);
      expect(sleepUnrefCount).toBe(1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // 同步抛错 Observer + 抛错 Logger 隔离
    const throwingLogger: Logger = {
      level: "debug",
      debug() {
        throw new Error("logger debug boom");
      },
      info() {
        throw new Error("logger info boom");
      },
      warn() {
        throw new Error("logger warn boom");
      },
      error() {
        throw new Error("logger error boom");
      },
      child() {
        return throwingLogger;
      },
    };
    const syncThrowMailer = createMailer({
      transport: new MemoryEmailTransport(),
      from: "no-reply@example.com",
      logger: throwingLogger,
      observer: {
        onOperation() {
          throw new Error("observer sync boom");
        },
      },
    });
    const r1 = await syncThrowMailer.send({ to: "u@example.com", subject: "Sync", text: "ok" });
    expect(r1.transport).toBe("memory");

    // 异步拒绝 Observer 隔离（不触发 unhandledRejection）
    const asyncRejectMailer = createMailer({
      transport: new MemoryEmailTransport(),
      from: "no-reply@example.com",
      observer: {
        async onOperation() {
          throw new Error("observer async boom");
        },
      },
    });
    const r2 = await asyncRejectMailer.send({ to: "u@example.com", subject: "Async", text: "ok" });
    expect(r2.transport).toBe("memory");
    await Promise.resolve();
  });

  test("supports multiple observers (merging observer + observers) with independent sync & async error isolation", async () => {
    const order: string[] = [];
    const seenByFirst: EmailObservation[] = [];
    const seenByLast: EmailObservation[] = [];

    const mailer = createMailer({
      transport: new MemoryEmailTransport(),
      from: "no-reply@example.com",
      observer: {
        onOperation(obs) {
          order.push("single");
          seenByFirst.push(obs);
        },
      },
      observers: [
        {}, // 无 onOperation 的空对象合法且被忽略
        {
          onOperation() {
            order.push("sync-throw");
            throw new Error("observer #2 sync boom");
          },
        },
        {
          async onOperation() {
            order.push("async-reject");
            throw new Error("observer #3 async boom");
          },
        },
        {
          onOperation(obs) {
            order.push("final");
            seenByLast.push(obs);
          },
        },
      ],
    });

    const result = await mailer.send({ to: "u@example.com", subject: "Multi", text: "ok" });
    expect(result.transport).toBe("memory");
    await Promise.resolve();

    expect(order).toEqual(["single", "sync-throw", "async-reject", "final"]);
    expect(seenByFirst).toHaveLength(1);
    expect(seenByLast).toHaveLength(1);
    expect(seenByLast[0]).toBe(seenByFirst[0]);
    expect(Object.isFrozen(seenByFirst[0])).toBe(true);
  });

  test("onBeforeSend injects trace/correlation headers across send/sendBatch/sendTemplate/webhook with CRLF safety and error isolation", async () => {
    const memory = new MemoryEmailTransport();
    let capturedHeadersRef: Record<string, string> | undefined;
    const seenSubjects: string[] = [];
    const seenToLists: Array<readonly string[]> = [];
    let currentTraceId: string | undefined = "req-abc-123";

    const mailer = createMailer({
      transport: memory,
      from: "no-reply@example.com",
      headers: { "X-App": "sunx", "X-Remove": "temp" },
      templates: {
        notify: (data: { title: string }) => ({
          subject: data.title,
          text: `Body for ${data.title}`,
        }),
      },
      onBeforeSend: (msg) => {
        seenSubjects.push(msg.subject);
        seenToLists.push(msg.to.map((item) => item.address));
        capturedHeadersRef = msg.headers;
        if (currentTraceId !== undefined) {
          msg.headers["X-Request-Id"] = currentTraceId;
          msg.headers["traceparent"] = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
          delete msg.headers["X-Remove"];
        }
      },
    });

    // 1. send() 注入头 + 外部后续修改引用不影响冻结快照
    await mailer.send({
      to: [{ name: "Ada", address: "ada@example.com" }],
      subject: "Single",
      text: "Hello",
      headers: { "x-request-id": "old-id" },
    });
    capturedHeadersRef!["X-Tampered"] = "later";
    const sent1 = memory.last()!.message;
    expect(sent1.headers).toEqual({
      "X-App": "sunx",
      "X-Request-Id": "req-abc-123",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    expect(sent1.headers["X-Tampered"]).toBeUndefined();

    // 2. sendBatch() 逐封注入
    await mailer.sendBatch([
      { to: "b1@example.com", subject: "Batch 1", text: "1" },
      { to: "b2@example.com", subject: "Batch 2", text: "2" },
    ]);
    expect(memory.outbox[1]?.message.headers["X-Request-Id"]).toBe("req-abc-123");
    expect(memory.outbox[2]?.message.headers["X-Request-Id"]).toBe("req-abc-123");

    // 3. sendTemplate() 注入
    await mailer.sendTemplate("notify", { title: "Alert" }, { to: "ops@example.com" });
    expect(memory.last()?.message.headers["X-Request-Id"]).toBe("req-abc-123");
    expect(seenSubjects).toEqual(["Single", "Batch 1", "Batch 2", "Alert"]);
    expect(seenToLists).toEqual([
      ["ada@example.com"],
      ["b1@example.com"],
      ["b2@example.com"],
      ["ops@example.com"],
    ]);

    // 4. 无修改快速路径（headers 未变更）与同名键原地覆盖值
    currentTraceId = undefined;
    await mailer.send({ to: "noop@example.com", subject: "Noop", text: "ok" });
    expect(memory.last()?.message.headers).toEqual({ "X-App": "sunx", "X-Remove": "temp" });

    const inPlaceMemory = new MemoryEmailTransport();
    const inPlaceMailer = createMailer({
      transport: inPlaceMemory,
      from: "no-reply@example.com",
      headers: { "X-App": "sunx" },
      onBeforeSend: (msg) => {
        msg.headers["X-App"] = "sunx-v2";
      },
    });
    await inPlaceMailer.send({ to: "u@example.com", subject: "InPlace", text: "ok" });
    expect(inPlaceMemory.last()?.message.headers).toEqual({ "X-App": "sunx-v2" });

    // 5. 传播至 WebhookEmailTransport 载荷
    let webhookPayload = "";
    const webhookMailer = createMailer({
      transport: new WebhookEmailTransport({
        url: "https://hooks.example.test/send",
        fetch: async (_input, init) => {
          webhookPayload = String(init?.body ?? "");
          return new Response(JSON.stringify({ id: "whk-trace-1" }), { status: 200 });
        },
      }),
      from: "no-reply@example.com",
      onBeforeSend: (msg) => {
        msg.headers["X-Request-Id"] = "req-webhook-9";
      },
    });
    await webhookMailer.send({ to: "wh@example.com", subject: "Hook", text: "ok" });
    expect((JSON.parse(webhookPayload) as { headers: Record<string, string> }).headers).toEqual({
      "X-Request-Id": "req-webhook-9",
    });

    // 6. CRLF / NUL / 非法头名注入安全校验：拒绝发送，批量时整批快速失败
    const crlfMemory = new MemoryEmailTransport();
    const crlfMailer = createMailer({
      transport: crlfMemory,
      from: "no-reply@example.com",
      onBeforeSend: (msg) => {
        if (msg.subject === "Poison") {
          msg.headers["X-Request-Id"] = "ok\r\nBcc: attacker@evil.com";
        }
      },
    });
    let crlfErr: unknown;
    try {
      await crlfMailer.send({ to: "u@example.com", subject: "Poison", text: "hi" });
    } catch (err) {
      crlfErr = err;
    }
    expect(crlfErr).toBeInstanceOf(EmailValidationError);
    expect((crlfErr as EmailValidationError).name).toBe("EmailValidationError");
    expect(crlfMemory.size).toBe(0);

    await expect(
      crlfMailer.sendBatch([
        { to: "ok@example.com", subject: "Clean", text: "1" },
        { to: "bad@example.com", subject: "Poison", text: "2" },
      ]),
    ).rejects.toThrow(EmailValidationError);
    expect(crlfMemory.size).toBe(0);

    // 7. 钩子同步抛错与误传异步拒绝均完全隔离，回退原头并继续发送
    const { logger, entries } = createRecordingLogger();
    const throwingHookMemory = new MemoryEmailTransport();
    const syncThrowHookMailer = createMailer({
      transport: throwingHookMemory,
      from: "no-reply@example.com",
      headers: { "X-Origin": "safe" },
      logger,
      onBeforeSend: (msg) => {
        msg.headers["X-Partial"] = "should-discard";
        throw new Error("trace store crashed");
      },
    });
    const okRes = await syncThrowHookMailer.send({
      to: "u@example.com",
      subject: "Safe",
      text: "ok",
    });
    expect(okRes.transport).toBe("memory");
    expect(throwingHookMemory.last()?.message.headers).toEqual({ "X-Origin": "safe" });
    expect(
      entries.some((e) => e.level === "warn" && e.context?.event === "email.beforeSendFailed"),
    ).toBe(true);

    const asyncRejectHookMailer = createMailer({
      transport: new MemoryEmailTransport(),
      from: "no-reply@example.com",
      onBeforeSend: (async () => {
        throw new Error("async hook rejected");
      }) as unknown as () => void,
    });
    const asyncOk = await asyncRejectHookMailer.send({
      to: "u@example.com",
      subject: "AsyncHook",
      text: "ok",
    });
    expect(asyncOk.transport).toBe("memory");
    await Promise.resolve();
  });

  test("supports standard [Symbol.asyncDispose]() via await using", async () => {
    let closeCalls = 0;
    let capturedMailer: Mailer | undefined;
    const ownedTransport: EmailTransport = {
      name: "disposable-transport",
      async send(msg) {
        return { id: "d1", transport: "disposable-transport", accepted: [msg.to[0]!.address] };
      },
      close() {
        closeCalls++;
      },
    };

    {
      await using mailer = createMailer({
        transport: ownedTransport,
        ownsTransport: true,
        from: "no-reply@example.com",
      });
      capturedMailer = mailer;
      await mailer.send({ to: "u@example.com", subject: "Using", text: "Hi" });
      expect(mailer.closed).toBe(false);
    }

    expect(capturedMailer?.closed).toBe(true);
    expect(closeCalls).toBe(1);
    await capturedMailer?.[Symbol.asyncDispose]();
    expect(closeCalls).toBe(1);
  });

  test("close() is idempotent, respects transport ownership, wraps close errors, and blocks closed operations", async () => {
    let externalClosed = 0;
    const externalTransport: EmailTransport = {
      name: "ext",
      async send(msg) {
        return { id: "1", transport: "ext", accepted: [msg.to[0]!.address] };
      },
      close() {
        externalClosed++;
      },
    };

    // 默认不拥有外部传入传输器
    const borrowed = createMailer({ transport: externalTransport, from: "no-reply@example.com" });
    await borrowed.close();
    await borrowed.close();
    expect(externalClosed).toBe(0);

    // 显式 ownsTransport: true 时只关闭一次（并发 close 幂等）
    let slowCloseCalls = 0;
    const ownedTransport: EmailTransport = {
      name: "owned",
      async send(msg) {
        return { id: "1", transport: "owned", accepted: [msg.to[0]!.address] };
      },
      async close() {
        slowCloseCalls++;
        await Bun.sleep(10);
      },
    };
    const owned = createMailer({
      transport: ownedTransport,
      ownsTransport: true,
      from: "no-reply@example.com",
    });
    await Promise.all([
      owned.close(),
      owned.close(),
      owned.onApplicationShutdown(),
      owned.dispose(),
    ]);
    expect(slowCloseCalls).toBe(1);
    expect(owned.closed).toBe(true);

    // 关闭后操作均抛出 EmailClosedError
    await expect(owned.send({ to: "a@example.com", subject: "S", text: "B" })).rejects.toThrow(
      EmailClosedError,
    );
    await expect(
      owned.sendBatch([{ to: "a@example.com", subject: "S", text: "B" }]),
    ).rejects.toThrow(EmailClosedError);
    await expect(owned.sendTemplate("t", {}, { to: "a@example.com" })).rejects.toThrow(
      EmailClosedError,
    );
    await expect(owned.verify()).rejects.toThrow(EmailClosedError);
    expect(() => owned.registerTemplate("t", () => ({ subject: "s", text: "b" }))).toThrow(
      EmailClosedError,
    );

    // close 抛错包装为 EmailTransportError
    const brokenCloseMailer = createMailer({
      transport: {
        name: "broken-close",
        async send(msg) {
          return { id: "1", transport: "broken-close", accepted: [msg.to[0]!.address] };
        },
        async close() {
          throw new Error("socket close failed");
        },
      },
      ownsTransport: true,
    });
    await expect(brokenCloseMailer.onModuleDestroy()).rejects.toThrow(EmailTransportError);
    expect(brokenCloseMailer.closed).toBe(true);
  });
});

describe("EmailModule (@sunxjs/core integration, forRootAsync, and startup rollback)", () => {
  test("EmailModule.forRoot integrates DI, Core LOGGER, and graceful shutdown", async () => {
    const memory = new MemoryEmailTransport();
    let closeCalls = 0;
    const origClose = memory.close.bind(memory);
    memory.close = () => {
      closeCalls++;
      origClose();
    };

    @Injectable(Mailer)
    class WelcomeService {
      constructor(readonly mailer: Mailer) {}
      send(to: string) {
        return this.mailer.send({ to, subject: "Welcome", text: "Hello from Core" });
      }
    }

    const emailModule = EmailModule.forRoot({
      transport: memory,
      ownsTransport: true,
      from: "no-reply@example.com",
    });

    const featureModule = defineModule({
      name: "WelcomeFeature",
      imports: [emailModule],
      providers: [WelcomeService],
      exports: [WelcomeService],
    });

    const { logger, entries, childCalls } = createRecordingLogger();
    const app = createApp({ name: "TestApp", imports: [featureModule, emailModule] }, { logger });

    await app.init();
    await app.start();

    // 验证 packageLogger(logger, "email") 仅包装一次（无双重 child 嵌套）
    expect(childCalls).toEqual([{ package: "email" }]);

    const svc = app.get(WelcomeService);
    await svc.send("ada@example.com");
    expect(memory.size).toBe(1);
    expect(
      entries.some((e) => e.context?.package === "email" && e.context?.event === "email.sent"),
    ).toBe(true);

    await app.stop();
    await app.close();
    expect(svc.mailer.closed).toBe(true);
    expect(closeCalls).toBe(1);
  });

  test("EmailModule.forRoot normalizes options once and wraps custom/core logger with packageLogger only once", async () => {
    let fromAddressReads = 0;
    const fromObj = {
      get address() {
        fromAddressReads++;
        return "single-pass@example.com";
      },
    };

    const customRec = createRecordingLogger();
    const appRec = createRecordingLogger();
    const memory = new MemoryEmailTransport();

    const emailModule = EmailModule.forRoot({
      transport: memory,
      from: fromObj,
      logger: customRec.logger,
    });
    const readsAfterForRoot = fromAddressReads;
    expect(readsAfterForRoot).toBeGreaterThan(0);

    const app = createApp(
      { name: "SinglePassApp", imports: [emailModule] },
      { logger: appRec.logger },
    );
    await app.init();

    // app.init() 实例化 Mailer 时不再重新规范化 from，且仅对 customLogger 包装一次
    expect(fromAddressReads).toBe(readsAfterForRoot);
    expect(customRec.childCalls).toEqual([{ package: "email" }]);
    expect(appRec.childCalls).toEqual([]);

    const mailer = app.get(Mailer);
    await mailer.send({ to: "u@example.com", subject: "Once", text: "ok" });
    expect(memory.last()?.message.from.address).toBe("single-pass@example.com");
    expect(customRec.entries.some((e) => e.context?.package === "email")).toBe(true);
    await app.close();

    // 独立 createMailer 也仅包装一次
    const standaloneRec = createRecordingLogger();
    const standalone = createMailer({
      transport: new MemoryEmailTransport(),
      logger: standaloneRec.logger,
    });
    expect(standaloneRec.childCalls).toEqual([{ package: "email" }]);
    await standalone.close();
  });

  test("EmailModule.forRootAsync validates eagerly and resolves options from Core container", async () => {
    expect(() => EmailModule.forRootAsync(null as never)).toThrow(EmailConfigurationError);
    expect(() => EmailModule.forRootAsync({} as never)).toThrow(EmailConfigurationError);
    expect(() =>
      EmailModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never }),
    ).toThrow(EmailConfigurationError);
    expect(() =>
      EmailModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
    ).toThrow(EmailConfigurationError);

    const MAIL_FROM = createToken<string>("test:mail:from");
    const memory = new MemoryEmailTransport();
    const configModule = defineModule({
      name: "MailConfig",
      providers: [{ provide: MAIL_FROM, useValue: "async-sender@example.com" }],
      exports: [MAIL_FROM],
    });

    const emailModule = EmailModule.forRootAsync({
      imports: [configModule],
      inject: [MAIL_FROM],
      useFactory: async (from: string) => ({
        from,
        transport: memory,
        ownsTransport: true,
      }),
    });

    const asyncRec = createRecordingLogger();
    const app = createApp(
      { name: "AsyncEmailApp", imports: [emailModule] },
      { logger: asyncRec.logger },
    );
    await app.init();
    expect(asyncRec.childCalls).toEqual([{ package: "email" }]);
    const mailer = app.get(Mailer);
    await mailer.send({ to: "u@example.com", subject: "Async", text: "Works" });
    expect(memory.last()?.message.from.address).toBe("async-sender@example.com");
    await app.close();
    expect(mailer.closed).toBe(true);
  });

  test("startup rollback closes Mailer and owned transport when a sibling provider fails onModuleInit", async () => {
    let transportClosed = 0;
    const ownedTransport: EmailTransport = {
      name: "rollback-transport",
      async send(msg) {
        return { id: "1", transport: "rollback-transport", accepted: [msg.to[0]!.address] };
      },
      close() {
        transportClosed++;
      },
    };

    let capturedMailer: Mailer | undefined;

    @Injectable(Mailer)
    class FailingInitProvider implements OnModuleInit {
      constructor(mailer: Mailer) {
        capturedMailer = mailer;
      }
      onModuleInit(): void {
        throw new Error("database unavailable during init");
      }
    }

    const emailModule = EmailModule.forRoot({
      transport: ownedTransport,
      ownsTransport: true,
      from: "no-reply@example.com",
    });

    const brokenFeature = defineModule({
      name: "BrokenFeature",
      imports: [emailModule],
      providers: [FailingInitProvider],
    });

    const app = createApp(
      { name: "RollbackApp", imports: [emailModule, brokenFeature] },
      { logger: createLogger({ level: "silent" }) },
    );

    await expect(app.init()).rejects.toThrow("database unavailable during init");
    expect(capturedMailer).toBeDefined();
    expect(capturedMailer!.closed).toBe(true);
    expect(transportClosed).toBe(1);
  });
});

describe("LogEmailTransport", () => {
  test("logs structured email.log.sent summary without body by default and supports includeBody & debug level", async () => {
    const { logger, entries } = createRecordingLogger();
    const logTransport = new LogEmailTransport({ logger });
    const mailer = createMailer({
      transport: logTransport,
      from: "no-reply@example.com",
    });

    await mailer.verify();
    const result = await mailer.send({
      to: "user@example.com",
      subject: "Secret OTP",
      text: "Top secret code 123456",
      html: "<p>Top secret code 123456</p>",
      idempotencyKey: "otp-1",
    });
    expect(result.id.startsWith("log_")).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe("info");
    expect(entries[0]?.context?.package).toBe("email");
    expect(entries[0]?.context?.event).toBe("email.log.sent");
    expect(entries[0]?.context?.textLength).toBe(22);
    expect(entries[0]?.context?.htmlLength).toBe(29);
    expect(entries[0]?.context?.text).toBeUndefined();
    expect(entries[0]?.context?.html).toBeUndefined();

    // includeBody: true + level: "debug"
    const debugRec = createRecordingLogger();
    const bodyTransport = new LogEmailTransport({
      logger: debugRec.logger,
      level: "debug",
      includeBody: true,
      name: "dev-log",
    });
    const bodyMailer = createMailer({ transport: bodyTransport, from: "no-reply@example.com" });
    await bodyMailer.send({
      to: "dev@example.com",
      subject: "Preview",
      text: "Body text",
      html: "<p>Body html</p>",
    });
    expect(debugRec.entries[0]?.level).toBe("debug");
    expect(debugRec.entries[0]?.context?.transport).toBe("dev-log");
    expect(debugRec.entries[0]?.context?.text).toBe("Body text");
    expect(debugRec.entries[0]?.context?.html).toBe("<p>Body html</p>");

    // 抛错 Logger 隔离
    const crashingLogger: Logger = {
      level: "debug",
      debug() {},
      info() {
        throw new Error("log sink down");
      },
      warn() {},
      error() {},
      child() {
        return crashingLogger;
      },
    };
    const resilient = createMailer({
      transport: new LogEmailTransport({ logger: crashingLogger }),
      from: "no-reply@example.com",
    });
    const res = await resilient.send({ to: "u@example.com", subject: "Ok", text: "Hi" });
    expect(res.transport).toBe("log");

    // 已中止信号快速失败
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      logTransport.send({
        from: { address: "no-reply@example.com" },
        to: [{ address: "u@example.com" }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: "S",
        text: "B",
        attachments: [],
        headers: {},
        tags: [],
        signal: abortCtrl.signal,
      }),
    ).rejects.toThrow(EmailTransportError);

    // 非法选项校验
    expect(() => new LogEmailTransport(null as never)).toThrow(EmailConfigurationError);
    expect(() => new LogEmailTransport({ name: "  " })).toThrow(EmailConfigurationError);
    expect(() => new LogEmailTransport({ level: "warn" as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new LogEmailTransport({ includeBody: "yes" as never })).toThrow(
      EmailConfigurationError,
    );
  });
});

describe("batch retry, concurrency, graceful drain, logger inheritance, and optional() DI", () => {
  test("Mailer.sendBatch retries only the failing chunk with a stable idempotencyKey and attaches partial results", async () => {
    const attempts: Array<{ size: number; key: string | undefined }> = [];
    const chunkedTransport: EmailTransport = {
      name: "chunked-mock",
      maxBatchSize: 2,
      async send() {
        throw new Error("unused");
      },
      async sendBatch(messages) {
        const key = messages[0]?.idempotencyKey;
        attempts.push({ size: messages.length, key });
        // Chunk 0 (first 2 emails) always succeeds; chunk 1 fails once with retryable error then succeeds
        if (attempts.length === 2) {
          throw new EmailTransportError("chunked-mock", "temporary 503", {
            retryable: true,
            statusCode: 503,
          });
        }
        return messages.map((m, idx) => ({
          id: `ok_${attempts.length}_${idx}`,
          transport: "chunked-mock",
          accepted: [m.to[0]!.address],
        }));
      },
    };
    const { clock } = createFakeClock();
    const mailer = createMailer({
      transport: chunkedTransport,
      from: "no-reply@example.com",
      clock,
      retry: { maxAttempts: 2, delay: 10, maxDelay: 50, jitter: false },
    });
    const results = await mailer.sendBatch([
      { to: "a@example.com", subject: "0", text: "0" },
      { to: "b@example.com", subject: "1", text: "1" },
      { to: "c@example.com", subject: "2", text: "2" },
    ]);
    expect(results).toHaveLength(3);
    expect(attempts).toHaveLength(3);
    expect(attempts[0]?.size).toBe(2);
    expect(attempts[1]?.size).toBe(1);
    expect(attempts[2]?.size).toBe(1);
    expect(attempts[1]?.key).toBeTruthy();
    expect(attempts[1]?.key).toBe(attempts[2]?.key);

    // Non-retryable failure on second chunk preserves chunk 0 results on thrown EmailTransportError
    let call = 0;
    const permFailTransport: EmailTransport = {
      name: "perm-chunk",
      maxBatchSize: 2,
      async send() {
        throw new Error("unused");
      },
      async sendBatch(messages) {
        call++;
        if (call === 2) {
          throw new EmailTransportError("perm-chunk", "bad request", {
            retryable: false,
            statusCode: 400,
          });
        }
        return messages.map((m, i) => ({
          id: `p_${i}`,
          transport: "perm-chunk",
          accepted: [m.to[0]!.address],
        }));
      },
    };
    const permMailer = createMailer({ transport: permFailTransport, from: "no-reply@example.com" });
    let caught: unknown;
    try {
      await permMailer.sendBatch([
        { to: "a@example.com", subject: "0", text: "0" },
        { to: "b@example.com", subject: "1", text: "1" },
        { to: "c@example.com", subject: "2", text: "2" },
      ]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EmailTransportError);
    expect((caught as EmailTransportError).results).toHaveLength(2);
  });

  test("single-send sendBatch fallback respects batchConcurrency, preserves order, and Mailer.close() drains in-flight sends", async () => {
    let active = 0;
    let peak = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let closedAt: number | undefined;
    let sentFinishedAt: number | undefined;
    let seq = 0;
    const transport: EmailTransport = {
      name: "bounded-single",
      async send(msg) {
        active++;
        if (active > peak) peak = active;
        if (msg.subject === "slow") {
          await slowGate;
          sentFinishedAt = ++seq;
        } else {
          await Bun.sleep(10);
        }
        active--;
        return {
          id: msg.subject,
          transport: "bounded-single",
          accepted: [msg.to[0]!.address],
        };
      },
      async close() {
        closedAt = ++seq;
      },
    };
    const mailer = createMailer({
      transport,
      ownsTransport: true,
      from: "no-reply@example.com",
      batchConcurrency: 3,
    });
    const batchResults = await mailer.sendBatch(
      Array.from({ length: 7 }, (_, i) => ({
        to: `u${i}@example.com`,
        subject: `m${i}`,
        text: "body",
      })),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(batchResults.map((r) => r.id)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6"]);

    const pendingSend = mailer.send({ to: "u@example.com", subject: "slow", text: "wait" });
    await Bun.sleep(5);
    const closing = mailer.close();
    await Bun.sleep(5);
    expect(closedAt).toBeUndefined();
    releaseSlow();
    await Promise.all([pendingSend, closing]);
    expect(sentFinishedAt).toBeDefined();
    expect(closedAt).toBeDefined();
    expect(sentFinishedAt!).toBeLessThan(closedAt!);
  });

  test("LogEmailTransport inherits Mailer logger when omitted and EmailModule.forRootAsync accepts optional() dependency", async () => {
    const { logger, entries } = createRecordingLogger();
    const logTransport = new LogEmailTransport();
    const mailer = createMailer({
      transport: logTransport,
      from: "no-reply@example.com",
      logger,
    });
    await mailer.send({ to: "user@example.com", subject: "Inherited", text: "hi" });
    expect(entries.some((e) => e.context?.event === "email.log.sent")).toBe(true);

    const OPT_EMAIL_CFG = createToken<{ from: string }>("test:opt-email-cfg");
    const mod = EmailModule.forRootAsync({
      inject: [{ token: OPT_EMAIL_CFG, optional: true }] as const,
      useFactory: (cfg) => ({ from: cfg?.from ?? "fallback@example.com" }),
    });
    const app = createApp({ name: "EmailOptDep", imports: [mod] });
    await app.init();
    expect(app.get(Mailer)).toBeDefined();
    await app.close();
  });
});
