// @sunxjs/transform-ignore
import { assertOptionKeys } from "../module.ts";
import { normalizePrefix } from "../routing.ts";
import type { HttpMiddleware } from "../types.ts";
import {
  extractPathname,
  HEALTH_LIVENESS_PATH,
  probePaths,
  type HealthCheckMiddleware,
} from "./compose.ts";
import { checkPosFinite } from "./shared.ts";

export type HealthCheckFn = () => void | boolean | Promise<void | boolean>;

export interface HealthCheckOptions {
  readonly livenessPath?: string | false;
  readonly readinessPath?: string | false;
  readonly checks?: Readonly<Record<string, HealthCheckFn>>;
  readonly timeoutMs?: number;
}

const HEALTH_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
});

async function runCheck(
  fn: HealthCheckFn,
  timeoutMs: number,
): Promise<{ readonly status: "ok" | "error"; readonly message?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise<never>((_, rej) => {
        timer = setTimeout(
          () => rej(new Error(`Health check timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    return res === false
      ? { status: "error", message: "Health check returned false" }
      : { status: "ok" };
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Serves `/livez` (admitted during graceful drain via `HEALTH_LIVENESS_PATH`) and `/readyz`
 * probes (executing all configured dependency checks concurrently with per-check timeout).
 */
export function healthCheck(options: HealthCheckOptions = {}): HttpMiddleware {
  assertOptionKeys("healthCheck", options, [
    "livenessPath",
    "readinessPath",
    "checks",
    "timeoutMs",
  ]);
  const timeoutMs = options.timeoutMs ?? 5_000;
  checkPosFinite(timeoutMs, "healthCheck timeoutMs must be a positive finite number.");
  const live =
    options.livenessPath === false ? false : normalizePrefix(options.livenessPath ?? "/livez");
  const ready =
    options.readinessPath === false ? false : normalizePrefix(options.readinessPath ?? "/readyz");
  const checks = Object.entries(options.checks ?? {});
  const mw: HealthCheckMiddleware = {
    ...(live === false ? {} : { [HEALTH_LIVENESS_PATH]: live }),
    async handle(ctx, next) {
      if (ctx.method !== "GET" && ctx.method !== "HEAD") return next();
      const path = normalizePrefix(extractPathname(ctx.request.url));
      if (live !== false && path === live) {
        return new Response(ctx.method === "HEAD" ? null : '{"status":"ok"}', {
          status: 200,
          headers: HEALTH_HEADERS,
        });
      }
      if (ready !== false && path === ready) {
        const results: Record<
          string,
          { readonly status: "ok" | "error"; readonly message?: string }
        > = {};
        let healthy = true;
        if (checks.length > 0) {
          for (const [name, r] of await Promise.all(
            checks.map(async ([n, fn]) => [n, await runCheck(fn, timeoutMs)] as const),
          )) {
            results[name] = r;
            if (r.status !== "ok") healthy = false;
          }
        }
        return new Response(
          ctx.method === "HEAD"
            ? null
            : JSON.stringify({ status: healthy ? "ok" : "error", checks: results }),
          { status: healthy ? 200 : 503, headers: HEALTH_HEADERS },
        );
      }
      return next();
    },
  };
  probePaths.set(
    mw.handle,
    [live, ready].filter((p): p is string => p !== false),
  );
  return mw;
}
