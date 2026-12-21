import type { EmailObserver } from "@sunxjs/email";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `emailTelemetry()` 的可选配置项。 */
export interface EmailTelemetryOptions {
  /**
   * 可选邮件传输器标识（如 `"resend"`、`"smtp"`、`"primary"`）。
   * 提供非空字符串时会作为 `email.transport` 标签附加（优先于观测快照上的 `transport`）；
   * 省略时自动采用观测快照上的非空 `observation.transport`。
   */
  readonly transport?: string;
  /**
   * 可选默认模板标识（低基数模板名，如 `"welcome"`、`"password-reset"`）。
   * 若观测快照自身携带非空 `template` 字段则优先使用观测快照的值。
   */
  readonly template?: string;
  /**
   * 附加到所有邮件指标的低基数静态属性。
   * 内置 `email.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

/** 提取非空字符串，空字符串或非字符串返回 `undefined`。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 判断数值是否为有效的非负有限数（过滤负数、`NaN` 与 `Infinity`）。 */
function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 判断数值是否为有效的正有限数（用于单调递增的收件人计数，过滤 `0`、负数与非有限值）。 */
function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 将 `@sunxjs/email` 的 `EmailObserver` 操作观测转发到 Metrics（支持挂载在 `createMailer({ observer })` / `EmailModule`）。
 * 遵循低基数与隐私保护原则，绝不记录收件人邮箱地址、主题或邮件正文；适配器同步抛错与异步拒绝均由 `safeTelemetry()` 隔离。
 *
 * - 指标：
 *   - `email.operations`（Counter）：所有邮件操作均递增；
 *   - `email.errors`（Counter）：仅在 `outcome === "error"` 时递增；
 *   - `email.duration`（Histogram，毫秒）：记录非负有限耗时；
 *   - `email.recipients`（Counter）：按 `recipientCount` 累计收件人总数（仅正有限数），不含任何 PII 邮箱地址。
 * - 属性：`email.operation`、`email.outcome`，按需附加 `email.transport`、`email.template`、`error.type` 及自定义静态属性。
 */
export function emailTelemetry(
  telemetry: Telemetry,
  options: EmailTelemetryOptions = {},
): EmailObserver {
  const configuredTransport = nonEmptyString(options.transport);
  const configuredTemplate = nonEmptyString(options.template);
  // 初始化期一次性冻结静态基础属性快照，并在有界缓存中复用冻结元组以命中 PrometheusTelemetry WeakMap。
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined ? Object.freeze({ ...options.attributes }) : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);

  return tagTelemetrySource(
    {
      onOperation(observation): void {
        const transport = configuredTransport ?? nonEmptyString(observation.transport);
        const template =
          nonEmptyString((observation as { readonly template?: unknown }).template) ??
          configuredTemplate;
        const errorType =
          observation.outcome === "error" ? errorTypeOf(observation.error) : undefined;

        const cacheKey = `${observation.operation}\0${observation.outcome}\0${transport ?? ""}\0${template ?? ""}\0${errorType ?? ""}`;
        let attributes = attrsCache.get(cacheKey);
        if (attributes === undefined) {
          const builtIn: TelemetryAttributes = {
            "email.operation": observation.operation,
            "email.outcome": observation.outcome,
            ...(transport === undefined ? {} : { "email.transport": transport }),
            ...(template === undefined ? {} : { "email.template": template }),
            ...(errorType === undefined ? {} : { "error.type": errorType }),
          };
          attributes = attrsCache.set(
            cacheKey,
            Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
          );
        }

        safeTelemetry(() => telemetry.counter?.("email.operations", 1, attributes));

        if (observation.outcome === "error") {
          safeTelemetry(() => telemetry.counter?.("email.errors", 1, attributes));
        }

        if (isNonNegativeFinite(observation.durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.("email.duration", observation.durationMs, attributes),
          );
        }

        if (isPositiveFinite(observation.recipientCount)) {
          safeTelemetry(() =>
            telemetry.counter?.("email.recipients", observation.recipientCount!, attributes),
          );
        }
      },
    },
    telemetry,
  );
}
