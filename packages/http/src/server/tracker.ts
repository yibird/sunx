// @sunxjs/transform-ignore
import type { PooledChainSlot } from "../context/request-context.ts";
import type { TrackedRequest, WheelSlot } from "./types.ts";

/** Threshold below which timeouts use native `setTimeout` instead of the 250ms coarse wheel. */
export const COARSE_MS = 1_000;
/** Granularity of each timeout wheel bucket in milliseconds. */
export const TICK_MS = 250;
/** Maximum pooled free nodes retained by `RequestTracker` and `HttpServer` settle pools. */
export const MAX_FREE = 4_096;
/** Power-of-two ring buffer size (256 * 250ms = 64s full revolution). */
const RING_SIZE = 256;
const RING_MASK = RING_SIZE - 1;

/** Monomorphic pooled node implementation for `WheelSlot`. */
class WheelSlotNode implements WheelSlot {
  deadline = 0;
  epoch = -1;
  gen = 0;
  state: 0 | 1 | 2 = 0;
  onTimeout: (() => void) | undefined = undefined;
  host: ((slot: WheelSlot) => void) | undefined = undefined;
  ctx: unknown = undefined;
  route: unknown = undefined;
  resolve: ((res: Response) => void) | undefined = undefined;
  onFastOk: ((val: unknown) => void) | undefined = undefined;
  onChainOk: ((res: Response) => void) | undefined = undefined;
  onDoneOk: ((res: Response) => void) | undefined = undefined;
  onErr: ((err: unknown) => void) | undefined = undefined;
  timer: ReturnType<typeof setTimeout> | undefined = undefined;
  prev: WheelSlot | undefined = undefined;
  next: WheelSlot | undefined = undefined;
  free: WheelSlot | undefined = undefined;
}

interface TrackedWithSlot extends TrackedRequest {
  _trackIdx?: number;
  _chainSlot?: PooledChainSlot;
  readonly hasBag?: boolean;
}

/**
 * Tracks in-flight HTTP requests for graceful drain/abort and drives an O(1) hashed timing wheel
 * for request timeouts `>= 1,000ms`.
 *
 * Key design invariants:
 * 1. **3-state intrusive tracking (`_trackIdx`)**:
 *    - `-2`: untracked or already finished.
 *    - `-1`: counted in `#count` only (zero array write, zero GC barrier when no lazy bag exists).
 *    - `>= 0`: counted AND indexed in `#activeList` so `abortAll()` / `dispose()` can abort it.
 *    When a tracked request finishes, its pooled `_chainSlot` middleware runner (if any) is also
 *    released back to `composeMiddleware`'s freelist.
 * 2. **O(1) wheel wrap-around (`#minEpoch`)**:
 *    Long-horizon entries can alias the same `ring[idx]` slot across revolutions. `#minEpoch`
 *    (`Float64Array(256)`) tracks the minimum epoch stored in each bucket so `tick()` skips future
 *    aliased buckets in O(1) without walking the linked list.
 * 3. **Throw-safe draining**:
 *    `#drainRingSlot()` tracks `scanCompleted` and only performs a recovery pass in `finally` if a
 *    timeout callback throws mid-scan, preserving zero overhead on normal ticks.
 */
export class RequestTracker<T extends TrackedRequest = TrackedRequest> {
  readonly #activeList: T[] = [];
  #fallbackIdx: Map<T, number> | undefined;
  #ring: Array<WheelSlot | undefined> | undefined;
  #minEpoch: Float64Array | undefined;
  readonly #now: () => number;
  #count = 0;
  #free: WheelSlot | undefined;
  #freeSize = 0;
  #pending = 0;
  #gen = 0;
  #idleTicks = 0;
  #epoch = 0;
  #baseTime = 0;
  #ticker: ReturnType<typeof setInterval> | undefined;
  #idlePromise: Promise<void> | undefined;
  #idleResolve: (() => void) | undefined;
  draining = false;
  aborted = false;
  abortReason: unknown = undefined;
  disposed = false;

  constructor(nowFn: () => number = Date.now) {
    this.#now = nowFn;
  }

  get size(): number {
    return this.#count;
  }

  /** Zero-array, zero-write-barrier O(1) counter increment for live non-draining requests. */
  beginFast(req: T & { _trackIdx: number; readonly hasBag?: boolean }): void {
    if (req._trackIdx >= -1) return;
    req._trackIdx = -1;
    this.#count++;
    if (req.hasBag) this.track(req);
  }

  /** Lazily pins an already-counted `RequestContext` into `#activeList` when it touches scope/signal/onAbort. */
  track(req: T): void {
    const slot = req as TrackedWithSlot;
    if (slot._trackIdx !== -1) return;
    slot._trackIdx = this.#activeList.length;
    this.#activeList.push(req);
  }

  /** Registers an in-flight request; returns `false` if draining unless `allowDuringDrain` is true. */
  begin(req: T, allowDuringDrain = false): boolean {
    if (this.draining && !allowDuringDrain) return false;
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      if (slot._trackIdx >= -1) return true;
      slot._trackIdx = -1;
      this.#count++;
      if (slot.hasBag) this.track(req);
      return true;
    }
    const map = (this.#fallbackIdx ??= new Map());
    if (map.has(req)) return true;
    map.set(req, this.#activeList.length);
    this.#activeList.push(req);
    this.#count++;
    return true;
  }

  /** Idempotently marks a request finished, releases any pooled middleware slot, and notifies waiters at 0. */
  finish(req: T): void {
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      const idx = slot._trackIdx;
      if (idx < -1) {
        slot._trackIdx = -2;
        if (slot._chainSlot !== undefined) {
          const cs = slot._chainSlot;
          slot._chainSlot = undefined;
          cs.release();
        }
        return;
      }
      slot._trackIdx = -2;
      if (slot._chainSlot !== undefined) {
        const cs = slot._chainSlot;
        slot._chainSlot = undefined;
        cs.release();
      }
      if (idx >= 0) this.#removeAt(idx);
      if (this.#count > 0 && --this.#count === 0 && this.#idleResolve !== undefined)
        this.#resolveIdle();
      return;
    }
    const map = this.#fallbackIdx;
    const found = map?.get(req);
    if (found === undefined) return;
    map!.delete(req);
    this.#removeAt(found);
    if (this.#count > 0 && --this.#count === 0 && this.#idleResolve !== undefined)
      this.#resolveIdle();
  }

  /** Swap-remove in O(1) while keeping moved entries' `_trackIdx` / fallback map index in sync. */
  #removeAt(idx: number): void {
    const list = this.#activeList;
    const last = list.pop()!;
    if (idx < list.length) {
      list[idx] = last;
      const lastSlot = last as TrackedWithSlot;
      if (typeof lastSlot._trackIdx === "number") lastSlot._trackIdx = idx;
      else this.#fallbackIdx?.set(last, idx);
    }
  }

  active(): readonly T[] {
    return this.#activeList.slice();
  }

  waitForIdle(): Promise<void> {
    if (this.#count === 0) return Promise.resolve();
    return (this.#idlePromise ??= new Promise((r) => {
      this.#idleResolve = r;
    }));
  }

  abortAll(reason?: unknown): void {
    this.aborted = true;
    this.abortReason = reason;
    const snap = this.#activeList.slice();
    for (let i = 0; i < snap.length; i++) snap[i]!.abort(reason);
  }

  #allocSlot(): WheelSlot {
    const slot = this.#free;
    if (slot) {
      this.#free = slot.free;
      this.#freeSize--;
      slot.free = undefined;
      return slot;
    }
    return new WheelSlotNode();
  }

  #ensureWheelTicker(): void {
    this.#idleTicks = 0;
    this.#ring ??= new Array(RING_SIZE);
    if (this.#minEpoch === undefined) {
      const minEp = new Float64Array(RING_SIZE);
      minEp.fill(Number.POSITIVE_INFINITY);
      this.#minEpoch = minEp;
    }
    if (this.#ticker === undefined) {
      this.#baseTime = this.#now();
      this.#epoch = 0;
      this.#ticker = setInterval(() => this.tick(), TICK_MS);
      this.#ticker.unref?.();
    }
  }

  /**
   * Zero-closure pooled request timeout registration for `HttpServer`.
   * Eliminates per-request `onTimeout`, `cancel`, and `finishAfterTimeout` closures and `Map` churn.
   */
  acquireRequestTimeout(
    timeoutMs: number,
    host: (slot: WheelSlot) => void,
    ctx: unknown,
    resolve: (res: Response) => void,
  ): WheelSlot {
    const entry = this.#allocSlot();
    const gen = ++this.#gen;
    entry.gen = gen;
    entry.state = 0;
    entry.onTimeout = undefined;
    entry.host = host;
    entry.ctx = ctx;
    entry.resolve = resolve;
    if (timeoutMs < COARSE_MS) {
      entry.epoch = -1;
      const t = setTimeout(() => {
        if (entry.gen !== gen || entry.state !== 0) return;
        entry.state = 2;
        entry.timer = undefined;
        const fn = entry.host;
        entry.host = undefined;
        fn?.(entry);
      }, timeoutMs);
      t.unref?.();
      entry.timer = t;
      return entry;
    }
    this.#ensureWheelTicker();
    entry.timer = undefined;
    const deadline = this.#now() + timeoutMs;
    entry.deadline = deadline;
    this.#pending++;
    const n = Math.ceil((deadline - this.#baseTime) / TICK_MS) - 1;
    this.#placeFast(entry, n < this.#epoch ? this.#epoch : n);
    return entry;
  }

  /** Cancels an active `acquireRequestTimeout` slot before it fires and returns it to the free pool. */
  cancelRequestTimeout(entry: WheelSlot): void {
    if (entry.state !== 0) return;
    entry.state = 1;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    } else if (entry.epoch >= 0) {
      this.#unlink(entry);
      this.#pending--;
    }
    this.#release(entry);
  }

  /** Returns a timed-out (`state === 2`) request slot to the free pool once its late Promise settles. */
  releaseTimedOutSlot(entry: WheelSlot): void {
    if (this.disposed || entry.state !== 2) return;
    entry.state = 1;
    this.#release(entry);
  }

  /** Schedules a generic timeout returning an idempotent cancellation function. */
  scheduleTimeout(timeoutMs: number, onTimeout: () => void): () => void {
    if (timeoutMs < COARSE_MS) {
      let active = true;
      const t = setTimeout(() => {
        if (active) {
          active = false;
          onTimeout();
        }
      }, timeoutMs);
      t.unref?.();
      return () => {
        if (active) {
          active = false;
          clearTimeout(t);
        }
      };
    }
    this.#ensureWheelTicker();
    const entry = this.#allocSlot();
    const gen = ++this.#gen;
    entry.gen = gen;
    entry.state = 0;
    entry.deadline = this.#now() + timeoutMs;
    entry.onTimeout = onTimeout;
    entry.host = undefined;
    entry.ctx = undefined;
    entry.resolve = undefined;
    entry.timer = undefined;
    this.#pending++;
    this.#place(entry, this.#epochFor(entry.deadline));
    return () => {
      if (entry.gen !== gen || entry.state !== 0) return;
      entry.state = 1;
      entry.onTimeout = undefined;
      if (entry.epoch >= 0) {
        this.#unlink(entry);
        this.#pending--;
        this.#release(entry);
      }
    };
  }

  /** Clears all tracked requests, cancels the wheel ticker, and releases pooled slots. */
  clear(): void {
    for (let i = 0; i < this.#activeList.length; i++) {
      const slot = this.#activeList[i] as TrackedWithSlot;
      if (typeof slot._trackIdx === "number") slot._trackIdx = -2;
      if (slot._chainSlot !== undefined) {
        const cs = slot._chainSlot;
        slot._chainSlot = undefined;
        cs.release();
      }
    }
    this.#activeList.length = 0;
    this.#fallbackIdx?.clear();
    this.#count = 0;
    this.#ring?.fill(undefined);
    this.#minEpoch?.fill(Number.POSITIVE_INFINITY);
    this.#free = undefined;
    this.#freeSize = this.#pending = this.#idleTicks = this.#epoch = 0;
    this.#stopTicker();
    this.#resolveIdle();
  }

  /**
   * Advances the timeout wheel to the current clock epoch and fires all due entries.
   * Handles event-loop stalls by catching up across `span` epochs (bounded to `RING_SIZE` buckets).
   */
  tick(): void {
    const ring = this.#ring;
    const minEp = this.#minEpoch;
    const now = this.#now();
    const targetEnd = Math.max(this.#epoch, Math.floor((now - this.#baseTime) / TICK_MS) - 1);
    const startEpoch = this.#epoch;
    this.#epoch = targetEnd + 1;
    if (ring !== undefined && minEp !== undefined && this.#pending > 0) {
      const span = targetEnd - startEpoch;
      if (span < RING_SIZE) {
        for (let e = startEpoch; e <= targetEnd; e++) {
          const idx = e & RING_MASK;
          if (minEp[idx]! <= e && ring[idx] !== undefined) {
            this.#drainRingSlot(ring, minEp, idx, e, now);
          }
        }
      } else {
        for (let idx = 0; idx < RING_SIZE; idx++) {
          if (minEp[idx]! <= targetEnd && ring[idx] !== undefined) {
            this.#drainRingSlot(ring, minEp, idx, targetEnd, now);
          }
        }
      }
    }
    if (this.#pending !== 0) {
      this.#idleTicks = 0;
      return;
    }
    if (++this.#idleTicks >= 4) this.#stopTicker();
  }

  #drainRingSlot(
    ring: Array<WheelSlot | undefined>,
    minEp: Float64Array,
    idx: number,
    maxEpoch: number,
    now: number,
  ): void {
    let deferred: WheelSlot | undefined;
    let scanCompleted = false;
    minEp[idx] = Number.POSITIVE_INFINITY;
    try {
      let cur = ring[idx];
      while (cur !== undefined) {
        const next = cur.next;
        if (cur.epoch > maxEpoch) {
          if (cur.epoch < minEp[idx]!) minEp[idx] = cur.epoch;
          cur = next;
          continue;
        }
        this.#unlink(cur);
        if (cur.state !== 0) {
          this.#release(cur);
          cur = next;
          continue;
        }
        // Soundness guard: never fire before `deadline` even if clock quantized an entry early.
        if (cur.deadline > now) {
          cur.free = deferred;
          deferred = cur;
          cur = next;
          continue;
        }
        cur.state = 2;
        this.#pending--;
        const cb = cur.onTimeout;
        if (cb !== undefined) {
          cur.onTimeout = undefined;
          this.#release(cur);
          cb();
        } else {
          const host = cur.host;
          cur.host = undefined;
          host?.(cur);
        }
        // Re-read bucket head if callback mutated the ring slot, otherwise advance safely.
        cur = next !== undefined && next.epoch >= 0 ? next : ring[idx];
      }
      scanCompleted = true;
    } finally {
      // Only perform recovery scan if a timeout callback threw mid-scan.
      if (!scanCompleted) {
        let nextMin = Number.POSITIVE_INFINITY;
        let rem = ring[idx];
        while (rem !== undefined) {
          const next = rem.next;
          if (rem.epoch <= maxEpoch) {
            this.#unlink(rem);
            if (rem.state === 0) {
              rem.free = deferred;
              deferred = rem;
            } else {
              this.#release(rem);
            }
          } else if (rem.epoch < nextMin) {
            nextMin = rem.epoch;
          }
          rem = next;
        }
        minEp[idx] = nextMin;
      }
      while (deferred !== undefined) {
        const next = deferred.free;
        deferred.free = undefined;
        if (deferred.state === 0) {
          this.#place(deferred, this.#epochFor(deferred.deadline));
        } else {
          this.#pending--;
          this.#release(deferred);
        }
        deferred = next;
      }
    }
  }

  #unlink(entry: WheelSlot): void {
    const epoch = entry.epoch;
    if (epoch < 0) return;
    const ring = this.#ring;
    const idx = epoch & RING_MASK;
    const prev = entry.prev;
    const next = entry.next;
    if (prev !== undefined) prev.next = next;
    else if (ring !== undefined && ring[idx] === entry) {
      ring[idx] = next;
      if (next === undefined && this.#minEpoch !== undefined) {
        this.#minEpoch[idx] = Number.POSITIVE_INFINITY;
      }
    }
    if (next !== undefined) next.prev = prev;
    entry.prev = undefined;
    entry.next = undefined;
    entry.epoch = -1;
  }

  #release(entry: WheelSlot): void {
    entry.prev = undefined;
    entry.next = undefined;
    entry.onTimeout = undefined;
    entry.host = undefined;
    entry.ctx = undefined;
    entry.route = undefined;
    entry.resolve = undefined;
    entry.timer = undefined;
    entry.epoch = -1;
    if (this.#freeSize >= MAX_FREE) return;
    entry.free = this.#free;
    this.#free = entry;
    this.#freeSize++;
  }

  #placeFast(entry: WheelSlot, epoch: number): void {
    const ring = this.#ring!;
    const minEp = this.#minEpoch!;
    entry.epoch = epoch;
    const idx = epoch & RING_MASK;
    if (epoch < minEp[idx]!) minEp[idx] = epoch;
    const head = ring[idx];
    entry.prev = undefined;
    entry.next = head;
    if (head !== undefined) head.prev = entry;
    ring[idx] = entry;
  }

  #place(entry: WheelSlot, epoch: number): void {
    const ring = (this.#ring ??= new Array(RING_SIZE));
    let minEp = this.#minEpoch;
    if (minEp === undefined) {
      minEp = new Float64Array(RING_SIZE);
      minEp.fill(Number.POSITIVE_INFINITY);
      this.#minEpoch = minEp;
    }
    entry.epoch = epoch;
    const idx = epoch & RING_MASK;
    if (epoch < minEp[idx]!) minEp[idx] = epoch;
    const head = ring[idx];
    entry.prev = undefined;
    entry.next = head;
    if (head !== undefined) head.prev = entry;
    ring[idx] = entry;
  }

  #epochFor(deadline: number): number {
    const n = Math.ceil((deadline - this.#baseTime) / TICK_MS) - 1;
    return n < this.#epoch ? this.#epoch : n;
  }

  #stopTicker(): void {
    if (this.#ticker !== undefined) {
      clearInterval(this.#ticker);
      this.#ticker = undefined;
    }
    if (this.#pending === 0) {
      this.#epoch = 0;
    }
  }

  #resolveIdle(): void {
    const r = this.#idleResolve;
    this.#idleResolve = this.#idlePromise = undefined;
    r?.();
  }
}
