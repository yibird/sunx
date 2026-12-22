// @sunxjs/transform-ignore
import { createStateKey, HttpDefinitionError, type HttpContext } from "@sunxjs/http";

interface ActiveSpan {
  readonly name: string;
  readonly startNs: number;
  readonly description: string | undefined;
}

interface CompletedMetric {
  readonly name: string;
  readonly durationNs: number | undefined;
  readonly durationMs: number | undefined;
  readonly description: string | undefined;
}

interface TimingState {
  readonly active: Map<string, ActiveSpan>;
  readonly metrics: CompletedMetric[];
}

export const TIMING_STATE = createStateKey<TimingState>("sunx.http.timing");

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

export function assertToken(name: string, label: string): void {
  if (typeof name !== "string" || !TOKEN_RE.test(name)) {
    throw new HttpDefinitionError(`${label} must be a valid RFC 9110 HTTP token.`);
  }
}

export function escapeDesc(desc: string): string {
  let out = "";
  for (let i = 0; i < desc.length; i++) {
    const c = desc.charCodeAt(i);
    if (c < 32 || c === 127) continue;
    if (c === 34 || c === 92) out += "\\";
    out += desc[i]!;
  }
  return out;
}

function ensureState(ctx: HttpContext): TimingState {
  let s = ctx.get(TIMING_STATE);
  if (s === undefined) {
    s = { active: new Map(), metrics: [] };
    ctx.set(TIMING_STATE, s);
  }
  return s;
}

export function formatNs(ns: number, scale: number): number {
  const clamped = ns < 0 ? 0 : ns;
  return Math.round((clamped * scale) / 1_000_000) / scale;
}

export function formatMs(ms: number, scale: number): number {
  const clamped = ms < 0 ? 0 : ms;
  return Math.round(clamped * scale) / scale;
}

export function formatEntry(
  name: string,
  dur: number | undefined,
  description: string | undefined,
): string {
  let out = name;
  if (description !== undefined && description.length > 0) {
    out += `;desc="${escapeDesc(description)}"`;
  }
  if (dur !== undefined) {
    out += `;dur=${dur}`;
  }
  return out;
}

/** 启动一个基于 `Bun.nanoseconds()` 的命名计时跨度。 */
export function startTime(ctx: HttpContext, name: string, description?: string): void {
  assertToken(name, "timing metric name");
  ensureState(ctx).active.set(name, {
    name,
    startNs: Bun.nanoseconds(),
    description,
  });
}

/** 结束命名计时跨度并记录其耗时，返回以毫秒为单位的测量值（未找到对应跨度时返回 `undefined`）。 */
export function endTime(ctx: HttpContext, name: string): number | undefined {
  const endNs = Bun.nanoseconds();
  const state = ctx.get(TIMING_STATE);
  const span = state?.active.get(name);
  if (!span) return undefined;
  state!.active.delete(name);
  const durationNs = Math.max(0, endNs - span.startNs);
  state!.metrics.push({
    name: span.name,
    durationNs,
    durationMs: undefined,
    description: span.description,
  });
  return durationNs / 1_000_000;
}

/** 直接写入一条自定义 `Server-Timing` 指标（支持仅描述标签或显式毫秒耗时）。 */
export function setMetric(ctx: HttpContext, name: string, description: string): void;
export function setMetric(
  ctx: HttpContext,
  name: string,
  durationMs?: number,
  description?: string,
): void;
export function setMetric(
  ctx: HttpContext,
  name: string,
  durationOrDesc?: number | string,
  description?: string,
): void {
  assertToken(name, "timing metric name");
  let durMs: number | undefined;
  let desc: string | undefined = description;
  if (typeof durationOrDesc === "string") {
    desc = durationOrDesc;
  } else if (durationOrDesc !== undefined) {
    if (typeof durationOrDesc !== "number" || !Number.isFinite(durationOrDesc)) {
      throw new HttpDefinitionError("timing metric durationMs must be a finite number.");
    }
    durMs = durationOrDesc;
  }
  ensureState(ctx).metrics.push({
    name,
    durationNs: undefined,
    durationMs: durMs,
    description: desc,
  });
}

/**
 * 测量同步或异步操作 `fn` 的执行耗时。
 * 当 `fn` 同步返回时，全程不分配任何 `Promise`。
 */
export function wrapTime<T>(ctx: HttpContext, name: string, fn: () => T, description?: string): T {
  startTime(ctx, name, description);
  let asyncPending = false;
  try {
    const out = fn();
    if (isThenable(out)) {
      asyncPending = true;
      return Promise.resolve(out).finally(() => {
        endTime(ctx, name);
      }) as T;
    }
    return out;
  } finally {
    if (!asyncPending) endTime(ctx, name);
  }
}
