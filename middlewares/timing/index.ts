// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";
import {
  TIMING_STATE,
  assertToken,
  escapeDesc,
  formatNs,
  formatMs,
  formatEntry,
} from "./src/metrics.ts";

export { startTime, endTime, setMetric, wrapTime } from "./src/metrics.ts";

export interface TimingOptions {
  /** 是否自动记录整个请求的总耗时指标（默认 `true`）。 */
  readonly total?: boolean;
  /** 总耗时指标名（默认 `"total"`）。 */
  readonly totalName?: string;
  /** 总耗时指标描述（默认 `"Total"`；设为 `""` 可省略 `desc`）。 */
  readonly totalDescription?: string;
  /** 响应结束时是否自动闭合尚未调用 `endTime()` 的计时跨度（默认 `true`）。 */
  readonly autoEnd?: boolean;
  /** 毫秒小数位精度 `0..6`（默认 `4`，即 `0.1µs` 亚微秒级分辨率）。 */
  readonly precision?: number;
  /** 按请求动态启停 `Server-Timing` 输出（默认 `true`）。 */
  readonly enabled?: boolean | ((ctx: HttpContext) => boolean);
  /** 可选设置 `Timing-Allow-Origin` 响应头（`true` 为 `"*"`，或传入具体源字符串）。 */
  readonly crossOrigin?: boolean | string;
}

const ALLOWED_KEYS = [
  "total",
  "totalName",
  "totalDescription",
  "autoEnd",
  "precision",
  "enabled",
  "crossOrigin",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("timing options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`timing: unknown option "${key}".`);
    }
  }
}

function mutateHeaders(res: Response, apply: (h: Headers) => void): Response {
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

/**
 * 使用 `Bun.nanoseconds()` 记录亚微秒级请求与自定义操作耗时，并输出浏览器 DevTools 原生可见的标准 `Server-Timing` 响应头。
 * 标记 `sync: true`，在同步路由上完整保留 Sunx 的零 `Promise` 同步快速路径。
 */
export function timing(options: TimingOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const total = options.total !== false;
  const totalName = options.totalName ?? "total";
  assertToken(totalName, "timing totalName");
  const totalDescription = options.totalDescription ?? "Total";
  if (typeof totalDescription !== "string") {
    throw new HttpDefinitionError("timing totalDescription must be a string.");
  }
  const autoEnd = options.autoEnd !== false;
  const precision = options.precision ?? 4;
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw new HttpDefinitionError("timing precision must be an integer between 0 and 6.");
  }
  const scale = 10 ** precision;
  const enabledOpt = options.enabled ?? true;
  if (typeof enabledOpt !== "boolean" && typeof enabledOpt !== "function") {
    throw new HttpDefinitionError("timing enabled must be a boolean or predicate function.");
  }
  let timingAllowOrigin: string | undefined;
  if (options.crossOrigin === true) {
    timingAllowOrigin = "*";
  } else if (typeof options.crossOrigin === "string") {
    const trimmed = options.crossOrigin.trim();
    if (!trimmed) throw new HttpDefinitionError("timing crossOrigin string must not be empty.");
    timingAllowOrigin = trimmed;
  } else if (options.crossOrigin !== undefined && options.crossOrigin !== false) {
    throw new HttpDefinitionError("timing crossOrigin must be a boolean or non-empty string.");
  }

  const totalPrefix =
    totalDescription.length > 0
      ? `${totalName};desc="${escapeDesc(totalDescription)}";dur=`
      : `${totalName};dur=`;

  const applyHeader = (ctx: HttpContext, res: Response, startNs: number): Response => {
    const endNs = Bun.nanoseconds();
    const state = ctx.get(TIMING_STATE);
    let headerValue = "";

    if (state !== undefined) {
      const parts: string[] = [];
      for (let i = 0; i < state.metrics.length; i++) {
        const m = state.metrics[i]!;
        const dur =
          m.durationNs !== undefined
            ? formatNs(m.durationNs, scale)
            : m.durationMs !== undefined
              ? formatMs(m.durationMs, scale)
              : undefined;
        parts.push(formatEntry(m.name, dur, m.description));
      }
      if (autoEnd && state.active.size > 0) {
        for (const span of state.active.values()) {
          parts.push(
            formatEntry(span.name, formatNs(endNs - span.startNs, scale), span.description),
          );
        }
        state.active.clear();
      }
      if (total) {
        parts.push(`${totalPrefix}${formatNs(endNs - startNs, scale)}`);
      }
      headerValue = parts.join(", ");
    } else if (total) {
      headerValue = `${totalPrefix}${formatNs(endNs - startNs, scale)}`;
    }

    if (headerValue.length === 0 && timingAllowOrigin === undefined) return res;

    return mutateHeaders(res, (h) => {
      if (headerValue.length > 0) {
        const existing = h.get("server-timing");
        h.set("server-timing", existing ? `${existing}, ${headerValue}` : headerValue);
      }
      if (timingAllowOrigin !== undefined && !h.has("timing-allow-origin")) {
        h.set("timing-allow-origin", timingAllowOrigin);
      }
    });
  };

  return {
    name: "sunx:http-timing",
    sync: true,
    handle(ctx, next) {
      const active = typeof enabledOpt === "function" ? enabledOpt(ctx) : enabledOpt;
      if (!active) return (next as HttpSyncNext)();
      const startNs = total ? Bun.nanoseconds() : 0;
      const out = (next as HttpSyncNext)();
      if (out instanceof Response) {
        return applyHeader(ctx, out, startNs);
      }
      return out.then((res) => applyHeader(ctx, res, startNs));
    },
  };
}
