import { expect, test } from "bun:test";
import {
  createMailer,
  EmailCapabilityError,
  EmailTransportError,
  EmailValidationError,
  MemoryEmailTransport,
  type EmailObservation,
  type EmailTransport,
} from "@sunxjs/email";
import { emailTelemetry, type Telemetry, type TelemetryAttributes } from "../index.ts";

function records() {
  const counters: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const histograms: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const telemetry: Telemetry = {
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };
  return { telemetry, counters, histograms };
}

const observation = (
  value: Partial<EmailObservation> & { readonly template?: string } = {},
): EmailObservation => ({
  operation: "send",
  transport: "memory",
  outcome: "success",
  durationMs: 4,
  recipientCount: 1,
  messageCount: 1,
  ...value,
});

test("emailTelemetry records operations, errors, duration, recipients and optional transport/template/error.type", () => {
  const { telemetry, counters, histograms } = records();
  const observer = emailTelemetry(telemetry);

  // 1. 正常发送（含多收件人与观测侧 template）
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "success",
      durationMs: 12.5,
      recipientCount: 3,
      template: "welcome",
    }),
  );

  // 2. 0ms 耗时合法记录，recipientCount 为 0 / 负数 / NaN / Infinity / undefined 时不递增 email.recipients
  observer.onOperation!(
    observation({
      operation: "sendBatch",
      transport: "smtp",
      outcome: "success",
      durationMs: 0,
      recipientCount: 0,
    }),
  );
  observer.onOperation!(
    observation({
      operation: "verify",
      transport: "",
      outcome: "success",
      durationMs: -1,
      recipientCount: -2,
    }),
  );
  observer.onOperation!(
    observation({
      operation: "close",
      transport: "smtp",
      outcome: "success",
      durationMs: Number.NaN,
      recipientCount: Number.POSITIVE_INFINITY,
    }),
  );
  observer.onOperation!(
    observation({
      operation: "verify",
      transport: "smtp",
      outcome: "success",
      durationMs: Number.POSITIVE_INFINITY,
      recipientCount: undefined,
    }),
  );

  // 3. 错误观测：含 EmailTransportError error.type、普通 Error、空 name、非对象与 null
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "error",
      durationMs: 8,
      recipientCount: 2,
      error: new EmailTransportError("resend", "rate limited", { retryable: true }),
    }),
  );
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "error",
      durationMs: 2,
      recipientCount: undefined,
      error: new Error("plain failure"),
    }),
  );
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "error",
      durationMs: 1,
      recipientCount: undefined,
      error: { name: "" },
    }),
  );
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "error",
      durationMs: 1,
      recipientCount: undefined,
      error: "string-error",
    }),
  );
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "error",
      durationMs: 1,
      recipientCount: undefined,
      error: null,
    }),
  );

  // 正常发送指标检查
  expect(counters).toContainEqual({
    name: "email.operations",
    value: 1,
    attributes: {
      "email.operation": "send",
      "email.outcome": "success",
      "email.transport": "resend",
      "email.template": "welcome",
    },
  });
  expect(counters).toContainEqual({
    name: "email.recipients",
    value: 3,
    attributes: {
      "email.operation": "send",
      "email.outcome": "success",
      "email.transport": "resend",
      "email.template": "welcome",
    },
  });
  expect(histograms).toContainEqual({
    name: "email.duration",
    value: 12.5,
    attributes: {
      "email.operation": "send",
      "email.outcome": "success",
      "email.transport": "resend",
      "email.template": "welcome",
    },
  });

  // 0ms 耗时记录，但 recipientCount = 0 不产生 email.recipients
  expect(histograms).toContainEqual({
    name: "email.duration",
    value: 0,
    attributes: {
      "email.operation": "sendBatch",
      "email.outcome": "success",
      "email.transport": "smtp",
    },
  });

  // 空字符串 transport 不写入 email.transport 标签
  expect(counters).toContainEqual({
    name: "email.operations",
    value: 1,
    attributes: {
      "email.operation": "verify",
      "email.outcome": "success",
    },
  });

  // 错误观测：email.operations 与 email.errors 均携带 error.type，并记录失败收件人数
  expect(counters).toContainEqual({
    name: "email.operations",
    value: 1,
    attributes: {
      "email.operation": "send",
      "email.outcome": "error",
      "email.transport": "resend",
      "error.type": "EmailTransportError",
    },
  });
  expect(counters).toContainEqual({
    name: "email.errors",
    value: 1,
    attributes: {
      "email.operation": "send",
      "email.outcome": "error",
      "email.transport": "resend",
      "error.type": "EmailTransportError",
    },
  });
  expect(counters).toContainEqual({
    name: "email.recipients",
    value: 2,
    attributes: {
      "email.operation": "send",
      "email.outcome": "error",
      "email.transport": "resend",
      "error.type": "EmailTransportError",
    },
  });

  // 全部收件人计数仅两条合法正数记录（3 与 2）
  expect(counters.filter((c) => c.name === "email.recipients")).toHaveLength(2);
  // 全部错误计数共 5 条（其中 3 条无 error.type，普通 Error 携带 error.type = "Error"）
  const errors = counters.filter((c) => c.name === "email.errors");
  expect(errors).toHaveLength(5);
  expect(errors.filter((e) => e.attributes?.["error.type"] === undefined)).toHaveLength(3);
  expect(errors.filter((e) => e.attributes?.["error.type"] === "Error")).toHaveLength(1);
  // 非法耗时（-1 / NaN / Infinity）均被过滤
  expect(histograms).toHaveLength(7);
});

test("emailTelemetry supports options transport, template, and custom attributes precedence", () => {
  const { telemetry, counters } = records();
  const mutableAttrs: Record<string, string> = {
    "email.region": "eu-west",
    "email.operation": "should-not-overwrite",
    "email.outcome": "should-not-overwrite",
    "email.transport": "should-not-overwrite",
    "email.template": "should-not-overwrite",
    "error.type": "should-not-overwrite",
  };
  const observer = emailTelemetry(telemetry, {
    transport: "resend-eu",
    template: "default-tpl",
    attributes: mutableAttrs,
  });
  // 初始化后的外部修改不影响已冻结的快照
  mutableAttrs["email.region"] = "mutated";

  // options.transport 优先于 observation.transport；options.template 作为默认模板
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "success",
      recipientCount: 1,
    }),
  );
  expect(counters[0]!.attributes).toEqual({
    "email.region": "eu-west",
    "email.operation": "send",
    "email.outcome": "success",
    "email.transport": "resend-eu",
    "email.template": "default-tpl",
    "error.type": "should-not-overwrite",
  });

  // 观测自带的 template 优先于 options.template；失败时内置 error.type 覆盖自定义属性
  observer.onOperation!(
    observation({
      operation: "send",
      transport: "resend",
      outcome: "error",
      template: "password-reset",
      error: new EmailValidationError("invalid recipient"),
    }),
  );
  expect(counters.find((c) => c.name === "email.errors")!.attributes).toEqual({
    "email.region": "eu-west",
    "email.operation": "send",
    "email.outcome": "error",
    "email.transport": "resend-eu",
    "email.template": "password-reset",
    "error.type": "EmailValidationError",
  });

  // 空字符串 options.transport / options.template 视为未配置
  const { telemetry: t2, counters: c2 } = records();
  const observer2 = emailTelemetry(t2, { transport: "", template: "" });
  observer2.onOperation!(observation({ transport: "", recipientCount: undefined }));
  expect(c2[0]!.attributes).toEqual({
    "email.operation": "send",
    "email.outcome": "success",
  });
});

test("emailTelemetry supports partial Telemetry and isolates sync/async adapter failures", async () => {
  // 空对象适配器
  const noopObserver = emailTelemetry({});
  expect(() =>
    noopObserver.onOperation!(observation({ outcome: "error", recipientCount: 2 })),
  ).not.toThrow();

  // 同步抛错适配器
  const syncObserver = emailTelemetry({
    counter() {
      throw new Error("counter boom");
    },
    histogram() {
      throw new Error("histogram boom");
    },
  });
  expect(() =>
    syncObserver.onOperation!(observation({ outcome: "error", recipientCount: 2 })),
  ).not.toThrow();

  // 异步拒绝适配器不触发 unhandledRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const asyncObserver = emailTelemetry({
      counter: (() => Promise.reject(new Error("async counter"))) as Telemetry["counter"],
      histogram: (() => Promise.reject(new Error("async histogram"))) as Telemetry["histogram"],
    });
    asyncObserver.onOperation!(
      observation({
        outcome: "error",
        recipientCount: 3,
        error: new EmailTransportError("smtp", "timeout"),
      }),
    );
    await Bun.sleep(10);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("emailTelemetry integrates with real @sunxjs/email createMailer without leaking PII addresses", async () => {
  const { telemetry, counters, histograms } = records();
  const transport = new MemoryEmailTransport();
  const mailer = createMailer({
    transport,
    from: "no-reply@sunx.dev",
    templates: {
      welcome: (data: { name: string }) => ({
        subject: `Welcome ${data.name}`,
        text: `Hello ${data.name}`,
      }),
    },
    observer: emailTelemetry(telemetry, { attributes: { service: "auth" } }),
  });

  try {
    // 1. 单封邮件（to 2 + cc 1 + bcc 1 = 4 位收件人）
    await mailer.send({
      to: ["alice@secret.example.com", "bob@secret.example.com"],
      cc: "carol@secret.example.com",
      bcc: "dave@secret.example.com",
      subject: "Confidential Invoice #999",
      text: "Top secret body",
    });

    expect(counters).toContainEqual({
      name: "email.operations",
      value: 1,
      attributes: {
        service: "auth",
        "email.operation": "send",
        "email.outcome": "success",
        "email.transport": "memory",
      },
    });
    expect(counters).toContainEqual({
      name: "email.recipients",
      value: 4,
      attributes: {
        service: "auth",
        "email.operation": "send",
        "email.outcome": "success",
        "email.transport": "memory",
      },
    });

    // 2. 批量发送（2 封共 3 位收件人）
    await mailer.sendBatch([
      { to: "user1@secret.example.com", subject: "Batch 1", text: "hi" },
      {
        to: ["user2@secret.example.com", "user3@secret.example.com"],
        subject: "Batch 2",
        text: "hi",
      },
    ]);
    expect(counters).toContainEqual({
      name: "email.recipients",
      value: 3,
      attributes: {
        service: "auth",
        "email.operation": "sendBatch",
        "email.outcome": "success",
        "email.transport": "memory",
      },
    });

    // 3. 模板发送
    await mailer.sendTemplate("welcome", { name: "Ada" }, { to: "ada@secret.example.com" });
    expect(
      counters.filter(
        (c) => c.name === "email.operations" && c.attributes?.["email.operation"] === "send",
      ),
    ).toHaveLength(2);

    // 4. 校验失败抛出真实 EmailValidationError
    await expect(
      mailer.send({ to: "not-an-email", subject: "Bad", text: "hi" }),
    ).rejects.toBeInstanceOf(EmailValidationError);

    expect(counters).toContainEqual({
      name: "email.errors",
      value: 1,
      attributes: {
        service: "auth",
        "email.operation": "send",
        "email.outcome": "error",
        "email.transport": "memory",
        "error.type": "EmailValidationError",
      },
    });

    // 5. verify 成功
    await mailer.verify();
    expect(counters).toContainEqual({
      name: "email.operations",
      value: 1,
      attributes: {
        service: "auth",
        "email.operation": "verify",
        "email.outcome": "success",
        "email.transport": "memory",
      },
    });

    // 6. 验证所有耗时指标存在且绝不泄漏任何收件人邮箱或主题 PII
    expect(histograms.filter((h) => h.name === "email.duration")).toHaveLength(5);
    for (const entry of [...counters, ...histograms]) {
      const serialized = JSON.stringify(entry.attributes);
      expect(serialized).not.toContain("secret.example.com");
      expect(serialized).not.toContain("Confidential Invoice");
      expect(serialized).not.toContain("no-reply@sunx.dev");
    }
  } finally {
    await mailer.close();
  }

  // 7. 不支持 verify 的自定义传输器抛出 EmailCapabilityError
  const minimalTransport: EmailTransport = {
    name: "custom-minimal",
    async send() {
      return { id: "1", transport: "custom-minimal", accepted: ["a@example.com"] };
    },
  };
  const { telemetry: t2, counters: c2 } = records();
  const mailer2 = createMailer({
    transport: minimalTransport,
    observer: emailTelemetry(t2),
  });
  await expect(mailer2.verify()).rejects.toBeInstanceOf(EmailCapabilityError);
  expect(c2).toContainEqual({
    name: "email.errors",
    value: 1,
    attributes: {
      "email.operation": "verify",
      "email.outcome": "error",
      "email.transport": "custom-minimal",
      "error.type": "EmailCapabilityError",
    },
  });
  await mailer2.close();
});
