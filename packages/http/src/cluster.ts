// @sunxjs/transform-ignore
import { availableParallelism } from "node:os";
import type { Logger } from "@sunxjs/core";
import { HttpDefinitionError } from "./errors/index.ts";
import type { HttpServerSettings } from "./server/types.ts";

/** Returns `true` when the current process was spawned as a worker by `serveCluster()`. */
export function isClusterWorker(): boolean {
  return process.env.SUNX_CLUSTER_WORKER === "1";
}

/** Returns the zero-based worker ID assigned by `serveCluster()`, or `undefined` outside cluster mode. */
export function clusterWorkerId(): number | undefined {
  if (!isClusterWorker()) return undefined;
  const raw = process.env.SUNX_CLUSTER_WORKER_ID;
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Merges cluster-injected environment overrides (`SUNX_REUSE_PORT`, `SUNX_CLUSTER_PORT`,
 * `SUNX_CLUSTER_HOSTNAME`) onto an `HttpServerSettings` object.
 *
 * Inside worker processes on Linux (when `reusePort` is enabled), sets `reusePort: true` so the
 * kernel distributes incoming TCP connections across all workers sharing the same listening port.
 */
export function clusterServerSettings(base: HttpServerSettings = {}): HttpServerSettings {
  const reusePort =
    base.reusePort !== undefined
      ? base.reusePort
      : process.env.SUNX_REUSE_PORT === "1"
        ? true
        : undefined;
  const envPort = process.env.SUNX_CLUSTER_PORT;
  const port =
    envPort !== undefined && envPort !== "" && Number.isInteger(Number(envPort))
      ? Number(envPort)
      : base.port;
  const hostname = process.env.SUNX_CLUSTER_HOSTNAME || base.hostname;
  return {
    ...base,
    ...(port === undefined ? {} : { port }),
    ...(hostname === undefined ? {} : { hostname }),
    ...(reusePort === undefined ? {} : { reusePort }),
  };
}

/** Options controlling `serveCluster()`. */
export interface HttpClusterOptions {
  /** Path to the worker entrypoint script executed by `Bun.spawn()`. */
  readonly entry: string;
  /** Number of worker processes (defaults to `Math.max(1, availableParallelism())`). */
  readonly workers?: number;
  /** Optional listening port forwarded via `SUNX_CLUSTER_PORT`. */
  readonly port?: number;
  /** Optional listening hostname forwarded via `SUNX_CLUSTER_HOSTNAME`. */
  readonly hostname?: string;
  /** Extra environment variables passed to every worker process. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Extra Bun runtime CLI args prepended before `entry` (e.g. `["--preload", "..."]`). */
  readonly args?: readonly string[];
  /** Enable kernel `SO_REUSEPORT` flag (`SUNX_REUSE_PORT=1`). Defaults to `process.platform === "linux"`. */
  readonly reusePort?: boolean;
  /** Automatically respawn workers that exit unexpectedly (default `true`). */
  readonly respawn?: boolean;
  /** Maximum unexpected restart attempts per worker slot before giving up (default `5`). */
  readonly maxRestarts?: number;
  /** Graceful SIGTERM wait timeout (ms) before escalating to SIGKILL (default `10_000`). */
  readonly shutdownTimeoutMs?: number;
  /** Optional HTTP readiness probe executed for each worker during startup and rolling reload. */
  readonly readyCheck?: {
    readonly url: string;
    readonly timeoutMs?: number;
    readonly intervalMs?: number;
  };
  /** Optional logger for worker lifecycle events. */
  readonly logger?: Logger;
  /** OS signals that trigger graceful `cluster.close()`, or `false` to disable (default `["SIGINT", "SIGTERM"]`). */
  readonly signals?: readonly NodeJS.Signals[] | false;
}

/** Live snapshot describing a single worker slot managed by `HttpCluster`. */
export interface HttpClusterWorkerInfo {
  readonly id: number;
  readonly pid: number;
  readonly restarts: number;
  readonly startedAt: number;
}

/** Handle returned by `serveCluster()`. */
export interface HttpCluster {
  readonly workers: readonly HttpClusterWorkerInfo[];
  readonly reusePort: boolean;
  /** Performs a zero-downtime rolling restart, replacing one worker at a time. */
  reload(): Promise<void>;
  /** Gracefully stops all workers (SIGTERM -> wait up to `shutdownTimeoutMs` -> SIGKILL). */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = Object.freeze(["SIGINT", "SIGTERM"]);

interface ManagedWorker {
  readonly id: number;
  proc: Bun.Subprocess;
  restarts: number;
  startedAt: number;
  stopping: boolean;
}

async function waitForReadyUrl(url: string, timeoutMs: number, intervalMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.min(1_000, timeoutMs)) });
      if (res.ok) return;
      lastError = new Error(`Readiness probe ${url} returned HTTP ${res.status}.`);
    } catch (err) {
      lastError = err;
    }
    await Bun.sleep(intervalMs);
  }
  throw new HttpDefinitionError(`Cluster worker readiness check timed out after ${timeoutMs}ms.`, {
    cause: lastError,
  });
}

async function stopSubprocess(proc: Bun.Subprocess, timeoutMs: number): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
    await proc.exited.catch(() => undefined);
  }
}

/**
 * Spawns and supervises multiple Bun worker processes sharing a single TCP port via
 * `SO_REUSEPORT` on Linux (with rolling `reload()`, bounded crash respawn, and graceful `close()`).
 *
 * Workers opt into the cluster environment by calling `clusterServerSettings()` when constructing
 * `HttpModule.forRoot({ server: clusterServerSettings(...) })`.
 */
export async function serveCluster(options: HttpClusterOptions): Promise<HttpCluster> {
  if (!options || typeof options !== "object") {
    throw new HttpDefinitionError("serveCluster() options must be an object.");
  }
  if (typeof options.entry !== "string" || options.entry.trim() === "") {
    throw new HttpDefinitionError("serveCluster() requires a non-empty entry script path.");
  }
  const workerCount = options.workers ?? Math.max(1, availableParallelism());
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new HttpDefinitionError("serveCluster() workers must be a positive integer.");
  }
  const maxRestarts = options.maxRestarts ?? 5;
  if (!Number.isInteger(maxRestarts) || maxRestarts < 0) {
    throw new HttpDefinitionError("serveCluster() maxRestarts must be a non-negative integer.");
  }
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  if (!Number.isFinite(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
    throw new HttpDefinitionError("serveCluster() shutdownTimeoutMs must be a positive number.");
  }
  const reusePort = options.reusePort ?? process.platform === "linux";
  const respawn = options.respawn ?? true;
  const extraArgs = options.args ?? [];
  const logger = options.logger;
  const readyCheck = options.readyCheck;

  let closed = false;
  let closing: Promise<void> | undefined;
  let reloading: Promise<void> | undefined;
  const slots = new Map<number, ManagedWorker>();

  const spawnWorker = (id: number, restarts: number): ManagedWorker => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...options.env,
      SUNX_CLUSTER_WORKER: "1",
      SUNX_CLUSTER_WORKER_ID: String(id),
      SUNX_CLUSTER_WORKERS: String(workerCount),
      SUNX_REUSE_PORT: reusePort ? "1" : "0",
      ...(options.port === undefined ? {} : { SUNX_CLUSTER_PORT: String(options.port) }),
      ...(options.hostname === undefined ? {} : { SUNX_CLUSTER_HOSTNAME: options.hostname }),
    };
    const proc = Bun.spawn([process.execPath, ...extraArgs, options.entry], {
      env,
      stdout: "inherit",
      stderr: "inherit",
    });
    const managed: ManagedWorker = {
      id,
      proc,
      restarts,
      startedAt: Date.now(),
      stopping: false,
    };
    slots.set(id, managed);
    logger?.info(`Spawned HTTP cluster worker #${id} (pid=${proc.pid})`, {
      event: "http.cluster.workerSpawned",
      workerId: id,
      pid: proc.pid,
      restarts,
      reusePort,
    });
    void proc.exited.then(async (code) => {
      if (closed || managed.stopping) return;
      logger?.warn(`HTTP cluster worker #${id} exited unexpectedly (code=${code})`, {
        event: "http.cluster.workerExited",
        workerId: id,
        pid: proc.pid,
        code,
        restarts: managed.restarts,
      });
      if (!respawn || managed.restarts >= maxRestarts) return;
      const delayMs = Math.min(5_000, 100 * 2 ** managed.restarts);
      await Bun.sleep(delayMs);
      if (closed || managed.stopping || slots.get(id) !== managed) return;
      spawnWorker(id, managed.restarts + 1);
    });
    return managed;
  };

  for (let i = 0; i < workerCount; i++) {
    spawnWorker(i, 0);
  }

  if (readyCheck !== undefined) {
    try {
      await waitForReadyUrl(
        readyCheck.url,
        readyCheck.timeoutMs ?? 10_000,
        readyCheck.intervalMs ?? 50,
      );
    } catch (err) {
      closed = true;
      await Promise.allSettled([...slots.values()].map((w) => stopSubprocess(w.proc, 2_000)));
      throw err;
    }
  }

  const detachSignals: (() => void)[] = [];
  const signals = options.signals === false ? [] : (options.signals ?? DEFAULT_SIGNALS);
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closed = true;
    for (const fn of detachSignals.splice(0)) fn();
    closing = (async () => {
      const list = [...slots.values()];
      for (const w of list) w.stopping = true;
      await Promise.allSettled(list.map((w) => stopSubprocess(w.proc, shutdownTimeoutMs)));
      slots.clear();
    })();
    return closing;
  };

  for (const sig of signals) {
    const handler = () => {
      void close();
    };
    process.once(sig, handler);
    detachSignals.push(() => process.off(sig, handler));
  }

  const reload = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (reloading !== undefined) return reloading;
    reloading = (async () => {
      const ids = [...slots.keys()].sort((a, b) => a - b);
      for (const id of ids) {
        if (closed) break;
        const old = slots.get(id);
        if (!old) continue;
        // Start replacement before terminating old worker on SO_REUSEPORT for zero-downtime handoff.
        if (reusePort) {
          const replacement = spawnWorker(id, 0);
          if (readyCheck !== undefined) {
            try {
              await waitForReadyUrl(
                readyCheck.url,
                readyCheck.timeoutMs ?? 10_000,
                readyCheck.intervalMs ?? 50,
              );
            } catch (err) {
              replacement.stopping = true;
              slots.set(id, old);
              await stopSubprocess(replacement.proc, 2_000);
              throw err;
            }
          }
          old.stopping = true;
          await stopSubprocess(old.proc, shutdownTimeoutMs);
          slots.set(id, replacement);
        } else {
          old.stopping = true;
          await stopSubprocess(old.proc, shutdownTimeoutMs);
          if (!closed) {
            spawnWorker(id, 0);
            if (readyCheck !== undefined) {
              await waitForReadyUrl(
                readyCheck.url,
                readyCheck.timeoutMs ?? 10_000,
                readyCheck.intervalMs ?? 50,
              );
            }
          }
        }
      }
    })().finally(() => {
      reloading = undefined;
    });
    return reloading;
  };

  return {
    get workers(): readonly HttpClusterWorkerInfo[] {
      return [...slots.values()].map((w) =>
        Object.freeze({
          id: w.id,
          pid: w.proc.pid,
          restarts: w.restarts,
          startedAt: w.startedAt,
        }),
      );
    },
    reusePort,
    reload,
    close,
    [Symbol.asyncDispose]: close,
  };
}
