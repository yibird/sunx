// @sunxjs/transform-ignore

/** Default per-route maximum pooled slots (middleware chains & Tier 2 async settlement). */
export const DEFAULT_ROUTE_POOL_MAX = 256;
/** Default shared maximum pooled slots (`RequestTracker` wheel & `RequestSettlement` fallback). */
export const DEFAULT_SHARED_POOL_MAX = 1_024;
/** Default per-route low-water mark retained after idle shrink. */
export const DEFAULT_ROUTE_LOW_WATER = 16;
/** Default shared low-water mark retained after idle shrink. */
export const DEFAULT_SHARED_LOW_WATER = 64;
/** Default interval (ms) between idle pool shrink checks. */
export const DEFAULT_IDLE_SHRINK_MS = 30_000;

/** Configures route-level and shared freelist pool retention and idle shrinking. */
export interface HttpPoolOptions {
  /** Maximum pooled slots retained per route (default `256`). */
  readonly maxPerRoute?: number;
  /** Low-water mark kept per route after an idle shrink pass (default `16`). */
  readonly idleLowWater?: number;
  /** Interval in ms between idle shrink checks; `0` disables the timer (default `30_000`). */
  readonly idleShrinkMs?: number;
}

export interface NormalizedPoolConfig {
  readonly maxPerRoute: number;
  readonly idleLowWater: number;
  readonly idleShrinkMs: number;
}

interface PoolRegistration {
  readonly shrink: (lowWater: number) => void;
  readonly lowWater: number;
}

/**
 * Truncates an intrusive singly-linked freelist to at most `keep` nodes so unused closures
 * and lexical environments can be reclaimed by GC after traffic bursts.
 */
export function trimFreelist<T extends { free: T | undefined }>(
  head: T | undefined,
  keep: number,
): { readonly head: T | undefined; readonly size: number } {
  if (keep <= 0 || head === undefined) {
    return { head: undefined, size: 0 };
  }
  let cur = head;
  let kept = 1;
  while (kept < keep && cur.free !== undefined) {
    cur = cur.free;
    kept++;
  }
  cur.free = undefined;
  return { head, size: kept };
}

/**
 * Coordinates low-frequency idle shrinking across all shared and per-route object pools
 * without adding any instructions to the per-request hot path.
 */
export class PoolRegistry {
  readonly maxPerRoute: number;
  readonly idleLowWater: number;
  readonly idleShrinkMs: number;
  readonly #pools: PoolRegistration[] = [];
  #timer: ReturnType<typeof setInterval> | undefined = undefined;

  constructor(config?: Partial<NormalizedPoolConfig>) {
    this.maxPerRoute = config?.maxPerRoute ?? DEFAULT_ROUTE_POOL_MAX;
    this.idleLowWater = Math.min(config?.idleLowWater ?? DEFAULT_ROUTE_LOW_WATER, this.maxPerRoute);
    this.idleShrinkMs = config?.idleShrinkMs ?? DEFAULT_IDLE_SHRINK_MS;
  }

  register(shrink: (lowWater: number) => void, lowWater = this.idleLowWater): void {
    this.#pools.push({ shrink, lowWater });
  }

  shrinkAll(overrideLowWater?: number): void {
    const pools = this.#pools;
    for (let i = 0; i < pools.length; i++) {
      const entry = pools[i]!;
      entry.shrink(overrideLowWater ?? entry.lowWater);
    }
  }

  clearAll(): void {
    this.stopIdleShrink();
    const pools = this.#pools;
    for (let i = 0; i < pools.length; i++) {
      pools[i]!.shrink(0);
    }
    pools.length = 0;
  }

  startIdleShrink(isIdle: () => boolean): void {
    if (this.idleShrinkMs <= 0 || this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      if (isIdle()) this.shrinkAll();
    }, this.idleShrinkMs);
    this.#timer.unref?.();
  }

  stopIdleShrink(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}
