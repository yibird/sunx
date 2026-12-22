// @sunxjs/transform-ignore
import { HttpDefinitionError, type HttpMiddleware } from "@sunxjs/http";
import { normalizePath, extractPathname } from "./src/path.ts";

export type HealthCheckFn = () => void | boolean | Promise<void | boolean>;

export interface HealthOptions {
  readonly livenessPath?: string | false;
  readonly readinessPath?: string | false;
  readonly checks?: Readonly<Record<string, HealthCheckFn>>;
  readonly timeoutMs?: number;
}

const ALLOWED_KEYS = ["livenessPath", "readinessPath", "checks", "timeoutMs"] as const;

const HEALTH_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
});

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("health options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`health: unknown option "${key}".`);
    }
  }
}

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
 * Serves `/livez` (automatically admitted during graceful drain via `drainExemptPaths`) and
 * `/readyz` probes (executing all configured dependency checks concurrently with per-check timeout).
 */
export function health(options: HealthOptions = {}): HttpMiddleware {
  assertOptionKeys(options);
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new HttpDefinitionError("health timeoutMs must be a positive finite number.");
  }
  const live =
    options.livenessPath === false ? false : normalizePath(options.livenessPath ?? "/livez");
  const ready =
    options.readinessPath === false ? false : normalizePath(options.readinessPath ?? "/readyz");
  const checks = Object.entries(options.checks ?? {});
  const matchPaths = [live, ready].filter((p): p is string => p !== false);

  return {
    name: "sunx:http-health",
    matchMethods: ["GET", "HEAD"],
    matchPaths,
    ...(live === false ? {} : { drainExemptPaths: [live] }),
    async handle(ctx, next) {
      if (ctx.method !== "GET" && ctx.method !== "HEAD") return next();
      const path = normalizePath(extractPathname(ctx.request.url));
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
}
