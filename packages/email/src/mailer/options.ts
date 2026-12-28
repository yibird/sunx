import type { EmailObserver, EmailTemplateRenderer, NormalizedEmailAddress } from "../contracts.ts";
import { EmailConfigurationError } from "../errors.ts";
import {
  DEFAULT_MAX_ATTACHMENTS,
  DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
} from "../normalize/attachments.ts";
import { normalizeAddress, normalizeAddressList } from "../normalize/address.ts";
import { normalizeHeaders } from "../normalize/headers.ts";
import { validateTemplateEntry } from "../template.ts";
import {
  DEFAULT_BATCH_CONCURRENCY,
  type MailerOptions,
  type PreparedMailerOptions,
  systemEmailClock,
} from "./config.ts";
import {
  assertPositiveInteger,
  assertTransport,
  assertClock,
  normalizeRetryConfig,
  assertObserver,
} from "./validation.ts";
import { isArray, isBoolean, isFunc } from "@sunxjs/core/internal";

/**
 * 单次完成 `MailerOptions` 的急切校验与规范化（不创建默认传输器与 Logger 包装），
 * 供 `EmailModule.forRoot()` / `forRootAsync()` 与 `createMailer()` 共享，避免重复校验与规范化。
 */
export function prepareMailerOptions(options: MailerOptions): PreparedMailerOptions {
  if (typeof options !== "object" || options === null || isArray(options)) {
    throw new EmailConfigurationError("Mailer options must be an object.");
  }
  if ("defaults" in options && (options as { defaults?: unknown }).defaults !== undefined) {
    throw new EmailConfigurationError(
      'Unknown option "defaults" in MailerOptions. Pass "from", "replyTo", or "headers" at the top level instead.',
    );
  }

  if (options.transport !== undefined) {
    assertTransport(options.transport);
  }
  if (options.ownsTransport !== undefined && !isBoolean(options.ownsTransport)) {
    throw new EmailConfigurationError("Mailer ownsTransport must be a boolean.");
  }

  let from: NormalizedEmailAddress | undefined;
  if (options.from !== undefined) {
    try {
      from = normalizeAddress(options.from, "from");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid default sender (from) address.", { cause });
    }
  }

  let replyTo: readonly NormalizedEmailAddress[] | undefined;
  if (options.replyTo !== undefined) {
    try {
      replyTo = normalizeAddressList(options.replyTo, "replyTo");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid default replyTo address.", { cause });
    }
  }

  let headers: Readonly<Record<string, string>> | undefined;
  if (options.headers !== undefined) {
    try {
      headers = normalizeHeaders(options.headers, "headers");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid default headers.", { cause });
    }
  }

  let overrideTo: readonly NormalizedEmailAddress[] | undefined;
  if (options.overrideTo !== undefined) {
    try {
      overrideTo = normalizeAddressList(options.overrideTo, "overrideTo");
    } catch (cause) {
      throw new EmailConfigurationError("Invalid overrideTo address.", { cause });
    }
    if (overrideTo.length === 0) {
      throw new EmailConfigurationError("overrideTo must contain at least one recipient address.");
    }
  }

  const maxAttachments = assertPositiveInteger(
    options.maxAttachments,
    DEFAULT_MAX_ATTACHMENTS,
    "maxAttachments",
  );
  const maxTotalAttachmentBytes = assertPositiveInteger(
    options.maxTotalAttachmentBytes,
    DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
    "maxTotalAttachmentBytes",
  );
  const retry = normalizeRetryConfig(options.retry);
  const batchConcurrency = assertPositiveInteger(
    options.batchConcurrency,
    DEFAULT_BATCH_CONCURRENCY,
    "batchConcurrency",
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const templateMap = new Map<string, EmailTemplateRenderer<any>>();
  if (options.templates !== undefined) {
    if (
      typeof options.templates !== "object" ||
      options.templates === null ||
      isArray(options.templates)
    ) {
      throw new EmailConfigurationError("Mailer templates must be a plain object.");
    }
    for (const [name, renderer] of Object.entries(options.templates)) {
      templateMap.set(validateTemplateEntry(name, renderer), renderer);
    }
  }

  const activeObservers: EmailObserver[] = [];
  if (options.observer !== undefined) {
    assertObserver(options.observer, "observer");
    if (options.observer.onOperation !== undefined) {
      activeObservers.push(options.observer);
    }
  }
  if (options.observers !== undefined) {
    if (!isArray(options.observers)) {
      throw new EmailConfigurationError("Mailer observers must be an array.");
    }
    for (let i = 0; i < options.observers.length; i++) {
      const obs = options.observers[i]!;
      assertObserver(obs, `observers[${i}]`);
      if (obs.onOperation !== undefined) {
        activeObservers.push(obs);
      }
    }
  }

  if (options.onBeforeSend !== undefined && !isFunc(options.onBeforeSend)) {
    throw new EmailConfigurationError("Mailer onBeforeSend must be a function.");
  }

  if (options.clock !== undefined) {
    assertClock(options.clock);
  }

  return Object.freeze({
    transport: options.transport,
    ownsTransport: options.ownsTransport,
    defaults: Object.freeze({
      ...(from === undefined ? {} : { from }),
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(headers === undefined ? {} : { headers }),
      ...(overrideTo === undefined ? {} : { overrideTo }),
    }),
    limits: Object.freeze({
      maxAttachments,
      maxTotalAttachmentBytes,
    }),
    retry,
    batchConcurrency,
    templateEntries: Object.freeze([...templateMap.entries()]),
    observers: Object.freeze(activeObservers),
    onBeforeSend: options.onBeforeSend,
    logger: options.logger,
    clock: options.clock ?? systemEmailClock,
  });
}
