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
  readonly needsTracking?: boolean;
}

/**
 * Tracks in-flight HTTP requests for graceful drain/abort and drives an O(1) hashed timing wheel
 * for request timeouts `>= 1,000ms`.
 *
 * Key design invariants:
 * 1. **3-state intrusive tracking (`_trackIdx`)**:
 *    - `-2`: untracked or already finished.
 *    - `-1`: counted in `#count` only (zero array write, zero GC barrier when no cleanup is needed).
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
  /** @internal Plain inline fields avoid ES `#private` brand checks on every async request. */
  readonly _activeList: T[] = [];
  _fallbackIdx: Map<T, number> | undefined;
  _ring: Array<WheelSlot | undefined> | undefined;
  _minEpoch: Float64Array | undefined;
  readonly _now: () => number;
  /** @internal */
  _count = 0;
  _free: WheelSlot | undefined;
  _freeSize = 0;
  _pending = 0;
  _gen = 0;
  _idleTicks = 0;
  _epoch = 0;
  _baseTime = 0;
  _ticker: ReturnType<typeof setInterval> | undefined;
  _idlePromise: Promise<void> | undefined;
  /** @internal */
  _idleResolve: (() => void) | undefined;
  draining = false;
  aborted = false;
  abortReason: unknown = undefined;
  disposed = false;

  constructor(nowFn: () => number = Date.now) {
    this._now = nowFn;
  }

  get size(): number {
    return this._count;
  }

  /** Zero-array, zero-write-barrier O(1) counter increment for live non-draining requests. */
  beginFast(req: T & { _trackIdx: number; readonly needsTracking?: boolean }): void {
    if (req._trackIdx >= -1) return;
    req._trackIdx = -1;
    this._count++;
    if (req.needsTracking) this.track(req);
  }

  /** Lazily pins an already-counted `RequestContext` into `_activeList` when it touches scope/signal/onAbort. */
  track(req: T): void {
    const slot = req as TrackedWithSlot;
    if (slot._trackIdx !== -1 || this.disposed) return;
    slot._trackIdx = this._activeList.length;
    this._activeList.push(req);
  }

  /** Registers an in-flight request; returns `false` if draining unless `allowDuringDrain` is true. */
  begin(req: T, allowDuringDrain = false): boolean {
    if (this.draining && !allowDuringDrain) return false;
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      if (slot._trackIdx >= -1) return true;
      slot._trackIdx = -1;
      this._count++;
      if (slot.needsTracking) this.track(req);
      return true;
    }
    const map = (this._fallbackIdx ??= new Map());
    if (map.has(req)) return true;
    map.set(req, this._activeList.length);
    this._activeList.push(req);
    this._count++;
    return true;
  }

  /** Monomorphic fast-path finish for server-managed `RequestContext` instances. */
  finishFast(slot: TrackedWithSlot & { _trackIdx: number }): void {
    const idx = slot._trackIdx;
    slot._trackIdx = -2;
    const cs = slot._chainSlot;
    if (cs !== undefined) {
      slot._chainSlot = undefined;
      cs.release();
    }
    if (idx < -1) return;
    if (idx >= 0) this._removeAt(idx);
    if (this._count > 0 && --this._count === 0 && this._idleResolve !== undefined)
      this._resolveIdle();
  }

  /** Idempotently marks a request finished, releases any pooled middleware slot, and notifies waiters at 0. */
  finish(req: T): void {
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      const idx = slot._trackIdx;
      slot._trackIdx = -2;
      if (slot._chainSlot !== undefined) {
        const cs = slot._chainSlot;
        slot._chainSlot = undefined;
        cs.release();
      }
      if (idx < -1) return;
      if (idx >= 0) this._removeAt(idx);
      if (this._count > 0 && --this._count === 0 && this._idleResolve !== undefined)
        this._resolveIdle();
      return;
    }
    const map = this._fallbackIdx;
    const found = map?.get(req);
    if (found === undefined) return;
    map!.delete(req);
    this._removeAt(found);
    if (this._count > 0 && --this._count === 0 && this._idleResolve !== undefined)
      this._resolveIdle();
  }

  /** Swap-remove in O(1) while keeping moved entries' `_trackIdx` / fallback map index in sync. */
  _removeAt(idx: number): void {
    const list = this._activeList;
    const last = list.pop()!;
    if (idx < list.length) {
      list[idx] = last;
      const lastSlot = last as TrackedWithSlot;
      if (typeof lastSlot._trackIdx === "number") lastSlot._trackIdx = idx;
      else this._fallbackIdx?.set(last, idx);
    }
  }

  active(): readonly T[] {
    return this._activeList.slice();
  }

  waitForIdle(): Promise<void> {
    if (this._count === 0) return Promise.resolve();
    return (this._idlePromise ??= new Promise((r) => {
      this._idleResolve = r;
    }));
  }

  abortAll(reason?: unknown): void {
    this.aborted = true;
    this.abortReason = reason;
    const snap = this._activeList.slice();
    for (let i = 0; i < snap.length; i++) snap[i]!.abort(reason);
  }

  _allocSlot(): WheelSlot {
    const slot = this._free;
    if (slot) {
      this._free = slot.free;
      this._freeSize--;
      slot.free = undefined;
      return slot;
    }
    return new WheelSlotNode();
  }

  _ensureWheelTicker(): void {
    this._idleTicks = 0;
    this._ring ??= new Array(RING_SIZE);
    if (this._minEpoch === undefined) {
      const minEp = new Float64Array(RING_SIZE);
      minEp.fill(Number.POSITIVE_INFINITY);
      this._minEpoch = minEp;
    }
    if (this._ticker === undefined) {
      this._baseTime = this._now();
      this._epoch = 0;
      this._ticker = setInterval(() => this.tick(), TICK_MS);
      this._ticker.unref?.();
    }
  }

  /**
   * Zero-closure pooled request timeout registration for `HttpServer`.
   * Eliminates per-request `onTimeout`, `cancel`, and `finishAfterTimeout` closures and `Map` churn.
   */
  acquireRequestTimeout(
    timeout: number,
    host: (slot: WheelSlot) => void,
    ctx: unknown,
    resolve: (res: Response) => void,
  ): WheelSlot {
    const entry = this._allocSlot();
    const gen = ++this._gen;
    entry.gen = gen;
    entry.state = 0;
    entry.onTimeout = undefined;
    entry.host = host;
    entry.ctx = ctx;
    entry.resolve = resolve;
    if (timeout < COARSE_MS) {
      entry.epoch = -1;
      const t = setTimeout(() => {
        if (entry.gen !== gen || entry.state !== 0) return;
        entry.state = 2;
        entry.timer = undefined;
        const fn = entry.host;
        entry.host = undefined;
        fn?.(entry);
      }, timeout);
      t.unref?.();
      entry.timer = t;
      return entry;
    }
    this._ensureWheelTicker();
    entry.timer = undefined;
    const deadline = this._now() + timeout;
    entry.deadline = deadline;
    this._pending++;
    const n = Math.ceil((deadline - this._baseTime) / TICK_MS) - 1;
    this._placeFast(entry, n < this._epoch ? this._epoch : n);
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
      this._unlink(entry);
      this._pending--;
    }
    this._release(entry);
  }

  /** Returns a timed-out (`state === 2`) request slot to the free pool once its late Promise settles. */
  releaseTimedOutSlot(entry: WheelSlot): void {
    if (this.disposed || entry.state !== 2) return;
    entry.state = 1;
    this._release(entry);
  }

  /** Schedules a generic timeout returning an idempotent cancellation function. */
  scheduleTimeout(timeout: number, onTimeout: () => void): () => void {
    if (timeout < COARSE_MS) {
      let active = true;
      const t = setTimeout(() => {
        if (active) {
          active = false;
          onTimeout();
        }
      }, timeout);
      t.unref?.();
      return () => {
        if (active) {
          active = false;
          clearTimeout(t);
        }
      };
    }
    this._ensureWheelTicker();
    const entry = this._allocSlot();
    const gen = ++this._gen;
    entry.gen = gen;
    entry.state = 0;
    entry.deadline = this._now() + timeout;
    entry.onTimeout = onTimeout;
    entry.host = undefined;
    entry.ctx = undefined;
    entry.resolve = undefined;
    entry.timer = undefined;
    this._pending++;
    this._place(entry, this._epochFor(entry.deadline));
    return () => {
      if (entry.gen !== gen || entry.state !== 0) return;
      entry.state = 1;
      entry.onTimeout = undefined;
      if (entry.epoch >= 0) {
        this._unlink(entry);
        this._pending--;
        this._release(entry);
      }
    };
  }

  /** Clears all tracked requests, cancels the wheel ticker, and releases pooled slots. */
  clear(): void {
    for (let i = 0; i < this._activeList.length; i++) {
      const slot = this._activeList[i] as TrackedWithSlot;
      if (typeof slot._trackIdx === "number") slot._trackIdx = -2;
      if (slot._chainSlot !== undefined) {
        const cs = slot._chainSlot;
        slot._chainSlot = undefined;
        cs.release();
      }
    }
    this._activeList.length = 0;
    this._fallbackIdx?.clear();
    this._count = 0;
    this._ring?.fill(undefined);
    this._minEpoch?.fill(Number.POSITIVE_INFINITY);
    this._free = undefined;
    this._freeSize = this._pending = this._idleTicks = this._epoch = 0;
    this._stopTicker();
    this._resolveIdle();
  }

  /**
   * Advances the timeout wheel to the current clock epoch and fires all due entries.
   * Handles event-loop stalls by catching up across `span` epochs (bounded to `RING_SIZE` buckets).
   */
  tick(): void {
    const ring = this._ring;
    const minEp = this._minEpoch;
    const now = this._now();
    const targetEnd = Math.max(this._epoch, Math.floor((now - this._baseTime) / TICK_MS) - 1);
    const startEpoch = this._epoch;
    this._epoch = targetEnd + 1;
    if (ring !== undefined && minEp !== undefined && this._pending > 0) {
      const span = targetEnd - startEpoch;
      if (span < RING_SIZE) {
        for (let e = startEpoch; e <= targetEnd; e++) {
          const idx = e & RING_MASK;
          if (minEp[idx]! <= e && ring[idx] !== undefined) {
            this._drainRingSlot(ring, minEp, idx, e, now);
          }
        }
      } else {
        for (let idx = 0; idx < RING_SIZE; idx++) {
          if (minEp[idx]! <= targetEnd && ring[idx] !== undefined) {
            this._drainRingSlot(ring, minEp, idx, targetEnd, now);
          }
        }
      }
    }
    if (this._pending !== 0) {
      this._idleTicks = 0;
      return;
    }
    if (++this._idleTicks >= 4) this._stopTicker();
  }

  _drainRingSlot(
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
        this._unlink(cur);
        if (cur.state !== 0) {
          this._release(cur);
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
        this._pending--;
        const cb = cur.onTimeout;
        if (cb !== undefined) {
          cur.onTimeout = undefined;
          this._release(cur);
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
            this._unlink(rem);
            if (rem.state === 0) {
              rem.free = deferred;
              deferred = rem;
            } else {
              this._release(rem);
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
          this._place(deferred, this._epochFor(deferred.deadline));
        } else {
          this._pending--;
          this._release(deferred);
        }
        deferred = next;
      }
    }
  }

  _unlink(entry: WheelSlot): void {
    const epoch = entry.epoch;
    if (epoch < 0) return;
    const ring = this._ring;
    const idx = epoch & RING_MASK;
    const prev = entry.prev;
    const next = entry.next;
    if (prev !== undefined) prev.next = next;
    else if (ring !== undefined && ring[idx] === entry) {
      ring[idx] = next;
      if (next === undefined && this._minEpoch !== undefined) {
        this._minEpoch[idx] = Number.POSITIVE_INFINITY;
      }
    }
    if (next !== undefined) next.prev = prev;
    entry.prev = undefined;
    entry.next = undefined;
    entry.epoch = -1;
  }

  _release(entry: WheelSlot): void {
    entry.prev = undefined;
    entry.next = undefined;
    entry.onTimeout = undefined;
    entry.host = undefined;
    entry.ctx = undefined;
    entry.route = undefined;
    entry.resolve = undefined;
    entry.timer = undefined;
    entry.epoch = -1;
    if (this._freeSize >= MAX_FREE) return;
    entry.free = this._free;
    this._free = entry;
    this._freeSize++;
  }

  _placeFast(entry: WheelSlot, epoch: number): void {
    const ring = this._ring!;
    const minEp = this._minEpoch!;
    entry.epoch = epoch;
    const idx = epoch & RING_MASK;
    if (epoch < minEp[idx]!) minEp[idx] = epoch;
    const head = ring[idx];
    entry.prev = undefined;
    entry.next = head;
    if (head !== undefined) head.prev = entry;
    ring[idx] = entry;
  }

  _place(entry: WheelSlot, epoch: number): void {
    const ring = (this._ring ??= new Array(RING_SIZE));
    let minEp = this._minEpoch;
    if (minEp === undefined) {
      minEp = new Float64Array(RING_SIZE);
      minEp.fill(Number.POSITIVE_INFINITY);
      this._minEpoch = minEp;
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

  _epochFor(deadline: number): number {
    const n = Math.ceil((deadline - this._baseTime) / TICK_MS) - 1;
    return n < this._epoch ? this._epoch : n;
  }

  _stopTicker(): void {
    if (this._ticker !== undefined) {
      clearInterval(this._ticker);
      this._ticker = undefined;
    }
    if (this._pending === 0) {
      this._epoch = 0;
    }
  }

  /** @internal */
  _resolveIdle(): void {
    const r = this._idleResolve;
    this._idleResolve = this._idlePromise = undefined;
    r?.();
  }
}
