import { expect, test } from "bun:test";
import * as email from "../index.ts";

const RUNTIME_EXPORTS = [
  "EMAIL_ERROR_CODES",
  "EmailCapabilityError",
  "EmailClosedError",
  "EmailConfigurationError",
  "EmailError",
  "EmailModule",
  "EmailTemplateError",
  "EmailTransportError",
  "EmailValidationError",
  "LogEmailTransport",
  "Mailer",
  "MemoryEmailTransport",
  "createMailer",
  "escapeHtml",
].sort();

test("@sunx/email runtime public API is fixed with no default export", () => {
  expect(Object.keys(email).sort()).toEqual(RUNTIME_EXPORTS);
  expect((email as Record<string, unknown>).default).toBeUndefined();
  expect(typeof email.Mailer.prototype[Symbol.asyncDispose]).toBe("function");

  // 编译期校验新增公共类型导出（EmailBeforeSendContext / EmailBeforeSendHook）
  const hook: email.EmailBeforeSendHook = (ctx: email.EmailBeforeSendContext) => {
    ctx.headers["X-Request-Id"] = "req-1";
  };
  expect(typeof hook).toBe("function");
});

test("root entry does not expose or import optional subpath transports or testing helpers", async () => {
  const rootRecord = email as Record<string, unknown>;
  expect(rootRecord.ResendEmailTransport).toBeUndefined();
  expect(rootRecord.WebhookEmailTransport).toBeUndefined();
  expect(rootRecord.SmtpEmailTransport).toBeUndefined();
  expect(rootRecord.verifyEmailTransportContract).toBeUndefined();

  const indexSource = await Bun.file(new URL("../index.ts", import.meta.url)).text();
  expect(indexSource).not.toContain("transports/resend");
  expect(indexSource).not.toContain("transports/webhook");
  expect(indexSource).not.toContain("transports/smtp");
  expect(indexSource).not.toContain("testing/contracts");
});

test("EMAIL_ERROR_CODES are frozen, unique, and mapped to SXE9000-SXE9006", () => {
  expect(Object.isFrozen(email.EMAIL_ERROR_CODES)).toBe(true);
  expect(email.EMAIL_ERROR_CODES).toEqual({
    Email: "SXE9000",
    Configuration: "SXE9001",
    Validation: "SXE9002",
    Transport: "SXE9003",
    Template: "SXE9004",
    Closed: "SXE9005",
    Capability: "SXE9006",
  });

  const values = Object.values(email.EMAIL_ERROR_CODES);
  expect(new Set(values).size).toBe(values.length);
});

test("public error classes preserve names, codes, causes, and structured fields", () => {
  const cause = new Error("root-cause");
  const base = new email.EmailError("base", { cause });
  const config = new email.EmailConfigurationError("bad config", { cause });
  const validation = new email.EmailValidationError("bad input", { cause });
  const transportRetryable = new email.EmailTransportError("resend", "rate limited", {
    retryable: true,
    statusCode: 429,
    cause,
  });
  const transportDefault = new email.EmailTransportError("smtp", "permanent reject");
  const template = new email.EmailTemplateError("welcome", "render failed", { cause });
  const closed = new email.EmailClosedError();
  const capability = new email.EmailCapabilityError("verify", "webhook", { cause });

  const all = [base, config, validation, transportRetryable, template, closed, capability];
  for (const err of all) {
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(email.EmailError);
  }

  expect(all.map((e) => e.name)).toEqual([
    "EmailError",
    "EmailConfigurationError",
    "EmailValidationError",
    "EmailTransportError",
    "EmailTemplateError",
    "EmailClosedError",
    "EmailCapabilityError",
  ]);
  expect(all.map((e) => e.code)).toEqual([
    "SXE9000",
    "SXE9001",
    "SXE9002",
    "SXE9003",
    "SXE9004",
    "SXE9005",
    "SXE9006",
  ]);

  expect(base.cause).toBe(cause);
  expect(transportRetryable.transport).toBe("resend");
  expect(transportRetryable.retryable).toBe(true);
  expect(transportRetryable.statusCode).toBe(429);
  expect(transportRetryable.cause).toBe(cause);
  expect(transportDefault.transport).toBe("smtp");
  expect(transportDefault.retryable).toBe(false);
  expect(transportDefault.statusCode).toBeUndefined();
  expect(template.template).toBe("welcome");
  expect(template.cause).toBe(cause);
  expect(closed.message).toContain("closed");
  expect(capability.capability).toBe("verify");
  expect(capability.transport).toBe("webhook");
  expect(capability.cause).toBe(cause);
});
