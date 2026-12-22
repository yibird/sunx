import { errorMessage } from "@sunxjs/core/internal";

/** 用于探测当前 Bun 运行时是否真正生效 `Bun.cron` 时区选项的固定基准时间。 */
const PROBE_FROM = new Date("2026-01-15T00:00:00Z");
const PROBE_EXPRESSION = "0 12 * * *";
/** 选择非整小时偏移（UTC+5:30）的 IANA 时区，避免与 UTC 在整点产生巧合相等。 */
const PROBE_ZONE = "Asia/Kolkata";

let timezoneSupport: boolean | undefined;
const validatedTimezones = new Set<string>();

/** 检测当前 Bun 运行时是否真正支持 `Bun.cron.parse` 的 `tz` 选项，结果按进程缓存。 */
export function supportsTimezone(): boolean {
  if (timezoneSupport !== undefined) return timezoneSupport;
  try {
    const utc = Bun.cron.parse(PROBE_EXPRESSION, PROBE_FROM, { tz: "UTC" });
    const zoned = Bun.cron.parse(PROBE_EXPRESSION, PROBE_FROM, { tz: PROBE_ZONE });
    timezoneSupport = utc !== null && zoned !== null && utc.getTime() !== zoned.getTime();
  } catch {
    timezoneSupport = false;
  }
  return timezoneSupport;
}

/** 校验时区名称是否可用；合法返回 `undefined`，非法返回可读诊断说明。 */
export function timezoneProblem(zone: unknown): string | undefined {
  if (typeof zone !== "string" || zone.trim() === "")
    return "timezone must be a non-empty IANA name.";
  // 拒绝类似 "+08:00" 的纯偏移写法，强制使用标准 IANA 时区名以正确处理夏令时与历史规则。
  if (/^[+-]/.test(zone)) return `"${zone}" is not an IANA time zone name.`;
  if (!validatedTimezones.has(zone)) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
    } catch {
      return `"${zone}" is not a valid IANA time zone.`;
    }
    validatedTimezones.add(zone);
  }
  if (zone !== "UTC" && !supportsTimezone()) {
    return `this Bun (${Bun.version}) ignores Bun.cron's timezone option; use UTC or upgrade to Bun >= 1.5.0.`;
  }
  return undefined;
}

/** Cron 下一次触发时间的解析结果。 */
export interface CronNextResult {
  readonly next?: number;
  readonly error?: string;
}

/** 解析 5 字段 Cron 表达式或命名表达式，计算严格晚于 `from` 的下一次触发时间（epoch 毫秒）。 */
export function nextCronAt(expression: unknown, timezone: string, from: number): CronNextResult {
  if (typeof expression !== "string" || expression.trim() === "") {
    return { error: "cron expression must be a non-empty string." };
  }
  try {
    const next = Bun.cron.parse(expression, new Date(from), { tz: timezone });
    if (next === null) return { error: "the expression has no future occurrence within 8 years." };
    if (!(next.getTime() > from)) return { error: "the expression produced no future fire time." };
    return { next: next.getTime() };
  } catch (cause) {
    return { error: errorMessage(cause) };
  }
}
