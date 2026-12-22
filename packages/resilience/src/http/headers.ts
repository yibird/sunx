import type { HttpContext } from "@sunxjs/http";
import {
  systemResilienceClock,
  type RateLimitDecision,
  type ResilienceClock,
} from "../contracts.ts";

/** 响应头风格：`"standard"` 使用 IETF `RateLimit-*`；`"legacy"` 使用 `X-RateLimit-*`。 */
export type RateLimitHeaderStyle = "standard" | "legacy" | "both" | "none";

/** 提取默认客户端限流键（优先使用 `ctx.ip`，回退路由与转发头）。 */
export function defaultHttpRateLimitKey(ctx: HttpContext): string {
  const ip =
    ctx.ip && ctx.ip.length > 0
      ? ctx.ip
      : ctx.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        ctx.headers.get("x-real-ip")?.trim() ||
        "anonymous";
  const route = ctx.route?.path || ctx.path;
  return `${ctx.method}:${route}:${ip}`;
}

export function buildRateLimitHeaders(
  decision: Pick<RateLimitDecision, "limit" | "remaining" | "resetAt" | "retryAfterMs">,
  style: RateLimitHeaderStyle,
  includeRetryAfter: boolean,
  clock: ResilienceClock = systemResilienceClock,
): Array<readonly [string, string]> {
  if (style === "none" && !includeRetryAfter) return [];
  const headers: Array<readonly [string, string]> = [];
  const resetSeconds = Math.max(0, Math.ceil((decision.resetAt - clock.now()) / 1000));
  const resetEpochSeconds = Math.ceil(decision.resetAt / 1000);

  if (style === "standard" || style === "both") {
    headers.push(["ratelimit-limit", String(decision.limit)]);
    headers.push(["ratelimit-remaining", String(Math.max(0, decision.remaining))]);
    headers.push(["ratelimit-reset", String(resetSeconds)]);
  }
  if (style === "legacy" || style === "both") {
    headers.push(["x-ratelimit-limit", String(decision.limit)]);
    headers.push(["x-ratelimit-remaining", String(Math.max(0, decision.remaining))]);
    headers.push(["x-ratelimit-reset", String(resetEpochSeconds)]);
  }
  if (includeRetryAfter) {
    const retryAfterSec = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    headers.push(["retry-after", String(retryAfterSec)]);
  }
  return headers;
}

/** 安全附加响应头；若响应头不可变（如 `Response.redirect`）则无损克隆。 */
export function attachHeaders(
  response: Response,
  pairs: ReadonlyArray<readonly [string, string]>,
): Response {
  if (pairs.length === 0) return response;
  try {
    for (const [k, v] of pairs) {
      response.headers.set(k, v);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [k, v] of pairs) {
      headers.set(k, v);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
