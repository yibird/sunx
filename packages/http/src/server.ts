// @sunxjs/transform-ignore
import type { BunRequest, Server, ServerWebSocket } from "bun";
import { findClassProviderModules, indexClassProviderModules } from "@sunxjs/core";
import type { ClassProviderDescriptor, InjectionToken, Logger, ModuleInput } from "@sunxjs/core";
import type { ModuleRef, ModuleRegistry } from "@sunxjs/core";
import {
  compileTrustedProxies,
  createHandlerInput,
  createRouteContextTemplate,
  parseQuery,
  RequestContext,
  type PooledChainSlot,
  type RouteContextTemplate,
} from "./context.ts";
import { resolveClientIp, type CompiledTrustedProxies } from "./context.ts";
import { CookieJar } from "./cookies.ts";
import { defaultStatusFor, ErrorFilter, HttpDefinitionError, HttpError } from "./errors.ts";
import { HttpShutdownTimeoutError, isErrorFilterClass } from "./errors.ts";
import {
  appliesToRoute,
  composeMiddleware,
  extractPathname,
  HEALTH_LIVENESS_PATH,
  usesBodyLimit,
  type HealthCheckMiddleware,
  type MiddlewareHandler,
} from "./middleware.ts";
import { assertOptionKeys, type ControllerEntry, type GatewayEntry } from "./module.ts";
import type { HttpModuleOptions, MiddlewareEntry, MiddlewareInput } from "./module.ts";
import {
  buildSerializedJsonResponse,
  canonicalRoutePath,
  compileRouteMatcher,
  discoverController,
  EMPTY_ROUTE_MATCHER,
  getControllerMetadata,
  getGatewayMetadata,
  lastMatchedParams,
  matchRouteFast,
  normalizePrefix,
  normalizeResult,
  prepareResponseHeaders,
  validateRouteMiddleware,
  type CompiledRouteMatcher,
  type DiscoveredRoute,
  type PreparedResponseHeaders,
} from "./routing.ts";
import {
  createSocketRuntime,
  discoverGateway,
  SseStream,
  type GatewayRuntime,
  type GatewaySocketData,
  type SocketContext,
} from "./realtime.ts";
import type { HttpContext, HttpMethod, HttpMiddleware, HttpMiddlewareFn } from "./types.ts";
import type { ReadonlyMetadataMap, RouteInfo, UpgradeContext, UpgradeDecision } from "./types.ts";
import {
  assertRouteSchemas,
  compileResponseProcessor,
  compileRouteValidator,
  type ResponseSchemaMode,
  type RouteInput,
  type SyncResponseSerializer,
} from "./validation.ts";

export type TrustedProxiesOption =
  boolean | number | readonly string[] | ((remoteAddress: string, request: Request) => boolean);

export interface HttpServerSettings {
  readonly port?: number;
  readonly hostname?: string;
  readonly reusePort?: boolean;
  readonly tls?: Bun.TLSOptions;
  readonly idleTimeout?: number;
  readonly maxRequestBodySize?: number;
  readonly development?: boolean;
  readonly trustedProxies?: TrustedProxiesOption;
}

export interface TrackedRequest {
  abort(reason?: unknown): void;
}

export interface WheelSlot {
  deadline: number;
  epoch: number;
  gen: number;
  /** 0 = pending, 1 = settled/cancelled, 2 = timedOut */
  state: 0 | 1 | 2;
  onTimeout: (() => void) | undefined;
  host: ((slot: WheelSlot) => void) | undefined;
  ctx: unknown;
  route: unknown;
  resolve: ((res: Response) => void) | undefined;
  onFastOk: ((val: unknown) => void) | undefined;
  onChainOk: ((res: Response) => void) | undefined;
  onDoneOk: ((res: Response) => void) | undefined;
  onErr: ((err: unknown) => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  prev: WheelSlot | undefined;
  next: WheelSlot | undefined;
  free: WheelSlot | undefined;
}

const COARSE_MS = 1_000;
const TICK_MS = 250;
const MAX_FREE = 4_096;
const RING_SIZE = 256;
const RING_MASK = RING_SIZE - 1;

let pendingTimedResolve: ((res: Response) => void) | undefined;
function captureTimedResolve(resolve: (res: Response) => void): void {
  pendingTimedResolve = resolve;
}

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
  /** Zero-array, zero-write-barrier O(1) counter increment when not draining. */
  beginFast(req: T & { _trackIdx: number; readonly hasBag?: boolean }): void {
    req._trackIdx = -1;
    this.#count++;
    if (req.hasBag) this.track(req);
  }
  /** Lazily pins an already-counted RequestContext into #activeList when it touches scope/signal/onAbort. */
  track(req: T): void {
    const slot = req as TrackedWithSlot;
    if (slot._trackIdx !== -1) return;
    slot._trackIdx = this.#activeList.length;
    this.#activeList.push(req);
  }
  begin(req: T, allowDuringDrain = false): boolean {
    if (this.draining && !allowDuringDrain) return false;
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      if (slot._trackIdx !== -2) return true;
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
  finish(req: T): void {
    const slot = req as TrackedWithSlot;
    if (typeof slot._trackIdx === "number") {
      const idx = slot._trackIdx;
      if (idx === -2) return;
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
   * Zero-closure pooled request timeout registration for `HttpServer.#withTimeout`.
   * Eliminates `onTimeout` closure, `cancel` closure, `finishAfterTimeout` closure, and `Map` churn.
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
    entry.deadline = this.#now() + timeoutMs;
    this.#pending++;
    this.#place(entry, this.#epochFor(entry.deadline));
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
        // Re-read head if callback mutated ring slot, otherwise advance safely
        cur = next !== undefined && next.epoch >= 0 ? next : ring[idx];
      }
      scanCompleted = true;
    } finally {
      // Only perform recovery scan if a timeout callback threw mid-scan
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

export type HttpServerState = "idle" | "starting" | "listening" | "draining" | "stopped";
export interface InjectRequestOptions {
  readonly method?: HttpMethod | (string & {});
  readonly url?: string;
  readonly path?: string;
  readonly headers?: Bun.HeadersInit;
  readonly query?:
    | Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>
    | URLSearchParams;
  readonly body?: unknown;
  readonly json?: unknown;
  readonly remoteAddress?: string;
  readonly signal?: AbortSignal;
}

class RouteRuntimeRecord {
  readonly info: RouteInfo;
  readonly timeoutMs: number;
  readonly moduleRef: ModuleRef;
  readonly preparedHeaders: PreparedResponseHeaders | undefined;
  readonly status: number | undefined;
  readonly defaultStatus: number;
  readonly syncResponseSerializer: SyncResponseSerializer | undefined;
  readonly chain: MiddlewareHandler | undefined;
  readonly invoke: (input: HttpContext) => unknown | Promise<unknown>;
  readonly invokeZero: (() => unknown | Promise<unknown>) | undefined;
  readonly fast: boolean;
  readonly captureBodyLength: boolean;
  readonly liveTpl: RouteContextTemplate;
  injectTpl: RouteContextTemplate | undefined = undefined;
  liveHeadTpl: RouteContextTemplate | undefined = undefined;
  injectHeadTpl: RouteContextTemplate | undefined = undefined;

  constructor(
    info: RouteInfo,
    timeoutMs: number,
    moduleRef: ModuleRef,
    preparedHeaders: PreparedResponseHeaders | undefined,
    status: number | undefined,
    defaultStatus: number,
    syncResponseSerializer: SyncResponseSerializer | undefined,
    chain: MiddlewareHandler | undefined,
    invoke: (input: HttpContext) => unknown | Promise<unknown>,
    invokeZero: (() => unknown | Promise<unknown>) | undefined,
    fast: boolean,
    captureBodyLength: boolean,
    liveTpl: RouteContextTemplate,
  ) {
    this.info = info;
    this.timeoutMs = timeoutMs;
    this.moduleRef = moduleRef;
    this.preparedHeaders = preparedHeaders;
    this.status = status;
    this.defaultStatus = defaultStatus;
    this.syncResponseSerializer = syncResponseSerializer;
    this.chain = chain;
    this.invoke = invoke;
    this.invokeZero = invokeZero;
    this.fast = fast;
    this.captureBodyLength = captureBodyLength;
    this.liveTpl = liveTpl;
  }
}

type RouteRuntime = RouteRuntimeRecord;

type BunRouteHandler = (
  req: BunRequest,
  srv: Server<GatewaySocketData>,
) => Response | undefined | Promise<Response | undefined>;
type SocketEvent = "open" | "message" | "close" | "ping" | "pong";

const EMPTY_META: ReadonlyMetadataMap = new Map() as ReadonlyMetadataMap;

function isEsClass(fn: Function): boolean {
  const desc = Object.getOwnPropertyDescriptor(fn, "prototype");
  return desc !== undefined && desc.writable === false;
}

const NATIVE_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const NATIVE_STATIC_CHAR = (() => {
  const table = new Uint8Array(128);
  const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~!$&'()+,;=@-";
  for (let i = 0; i < allowed.length; i++) table[allowed.charCodeAt(i)] = 1;
  return table;
})();

function isNativeSeg(s: string): boolean {
  const len = s.length;
  if (len === 0) return false;
  if (s.charCodeAt(0) === 58) {
    if (len < 2) return false;
    const c1 = s.charCodeAt(1);
    const startOk = (c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122) || c1 === 95 || c1 === 36;
    if (!startOk) return false;
    for (let i = 2; i < len; i++) {
      const c = s.charCodeAt(i);
      const ok =
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95 ||
        c === 36;
      if (!ok) return false;
    }
    return true;
  }
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || NATIVE_STATIC_CHAR[c] === 0) return false;
  }
  return true;
}

const FORBIDDEN_PARAM = new Set(["__proto__", "constructor", "prototype"]);
const isDynSeg = (s: string) => s.charCodeAt(0) === 58 || s === "*";
const segsOf = (p: string) => (p === "/" ? [] : p.slice(1).split("/"));

/** True when some request path could be matched by both `a` (no wildcards) and `b`. */
function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const tail = b.length > 0 && b[b.length - 1] === "*";
  const fixed = tail ? b.length - 1 : b.length;
  if (tail ? a.length < b.length : a.length !== b.length) return false;
  for (let i = 0; i < fixed; i++) {
    if (!isDynSeg(a[i]!) && !isDynSeg(b[i]!) && a[i] !== b[i]) return false;
  }
  return true;
}

interface ParsedNativeCandidate<R> {
  readonly route: R;
  readonly path: string;
  readonly method: HttpMethod;
  readonly segs: readonly string[];
  readonly eligible: boolean;
  readonly dynamic: boolean;
  readonly tail: boolean;
}

interface IndexedFixedBucket<R> {
  readonly all: readonly ParsedNativeCandidate<R>[];
  readonly pivot: number;
  readonly dynAtPivot: readonly ParsedNativeCandidate<R>[];
  readonly staticAtPivot: ReadonlyMap<string, readonly ParsedNativeCandidate<R>[]>;
}

function buildFixedBucket<R>(
  items: readonly ParsedNativeCandidate<R>[],
  len: number,
): IndexedFixedBucket<R> {
  if (len === 0 || items.length <= 4) {
    return { all: items, pivot: -1, dynAtPivot: items, staticAtPivot: new Map() };
  }
  // Choose the segment position minimizing worst-case comparisons (dynCount + largestStaticBucket)
  let bestPivot = 0;
  let bestWorstCase = Number.POSITIVE_INFINITY;
  const counts = new Map<string, number>();
  for (let k = 0; k < len; k++) {
    counts.clear();
    let dyn = 0;
    let maxGroup = 0;
    for (let i = 0; i < items.length; i++) {
      const seg = items[i]!.segs[k]!;
      if (isDynSeg(seg)) {
        dyn++;
      } else {
        const next = (counts.get(seg) ?? 0) + 1;
        counts.set(seg, next);
        if (next > maxGroup) maxGroup = next;
      }
    }
    const worstCase = dyn + maxGroup;
    if (worstCase < bestWorstCase) {
      bestWorstCase = worstCase;
      bestPivot = k;
      if (worstCase <= 1) break;
    }
  }
  const dynAtPivot: ParsedNativeCandidate<R>[] = [];
  const staticAtPivot = new Map<string, ParsedNativeCandidate<R>[]>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const seg = item.segs[bestPivot]!;
    if (isDynSeg(seg)) {
      dynAtPivot.push(item);
    } else {
      let group = staticAtPivot.get(seg);
      if (group === undefined) {
        group = [];
        staticAtPivot.set(seg, group);
      }
      group.push(item);
    }
  }
  return { all: items, pivot: bestPivot, dynAtPivot, staticAtPivot };
}

/**
 * Routes that can be served by Bun's native route table with results identical to the JS matcher
 * (and therefore to `server.fetch()` / `app.inject()`): canonical ASCII static and `:param` paths
 * whose method has no other dynamic or JS-only route able to match the same request path.
 * Everything else keeps going through `fetch` -> `#dispatch`.
 */
export function nativeRoutes<R extends { readonly info: RouteInfo }>(runtimes: readonly R[]) {
  const count = runtimes.length;
  const parsed = new Array<ParsedNativeCandidate<R>>(count);
  const tailByMethod = new Map<HttpMethod, ParsedNativeCandidate<R>[]>();
  const rawFixedByMethod = new Map<HttpMethod, Map<number, ParsedNativeCandidate<R>[]>>();

  for (let i = 0; i < count; i++) {
    const route = runtimes[i]!;
    const path = route.info.path;
    const method = route.info.method;
    const canon = canonicalRoutePath(path);
    const segs = segsOf(canon);
    let allNativeSeg = true;
    let dynamic = false;
    for (let j = 0; j < segs.length; j++) {
      const s = segs[j]!;
      if (isDynSeg(s)) dynamic = true;
      if (allNativeSeg && !isNativeSeg(s)) allNativeSeg = false;
    }
    const eligible = canon === path && NATIVE_METHODS.has(method) && allNativeSeg;
    const tail = segs.length > 0 && segs[segs.length - 1] === "*";
    const entry: ParsedNativeCandidate<R> = {
      route,
      path,
      method,
      segs,
      eligible,
      dynamic,
      tail,
    };
    parsed[i] = entry;
    if (dynamic || !eligible) {
      if (tail) {
        let list = tailByMethod.get(method);
        if (list === undefined) tailByMethod.set(method, (list = []));
        list.push(entry);
      } else {
        let byLen = rawFixedByMethod.get(method);
        if (byLen === undefined) rawFixedByMethod.set(method, (byLen = new Map()));
        let list = byLen.get(segs.length);
        if (list === undefined) byLen.set(segs.length, (list = []));
        list.push(entry);
      }
    }
  }

  const fixedByMethod = new Map<HttpMethod, Map<number, IndexedFixedBucket<R>>>();
  for (const [method, byLen] of rawFixedByMethod) {
    const indexed = new Map<number, IndexedFixedBucket<R>>();
    for (const [len, items] of byLen) indexed.set(len, buildFixedBucket(items, len));
    fixedByMethod.set(method, indexed);
  }

  const out: { path: string; method: HttpMethod; route: R; names: string[] }[] = [];
  for (let i = 0; i < count; i++) {
    const a = parsed[i]!;
    if (!a.eligible) continue;
    const names: string[] = [];
    let badParam = false;
    for (let j = 0; j < a.segs.length; j++) {
      const s = a.segs[j]!;
      if (s.charCodeAt(0) === 58) {
        const name = s.slice(1);
        if (FORBIDDEN_PARAM.has(name) || names.includes(name)) {
          badParam = true;
          break;
        }
        names.push(name);
      }
    }
    if (badParam) continue;
    if (a.dynamic) {
      let overlaps = false;
      const tails = tailByMethod.get(a.method);
      if (tails !== undefined) {
        for (let j = 0; j < tails.length; j++) {
          const b = tails[j]!;
          if (b !== a && pathsOverlap(a.segs, b.segs)) {
            overlaps = true;
            break;
          }
        }
      }
      if (!overlaps) {
        const bucket = fixedByMethod.get(a.method)?.get(a.segs.length);
        if (bucket !== undefined) {
          if (bucket.pivot === -1 || isDynSeg(a.segs[bucket.pivot]!)) {
            for (let j = 0; j < bucket.all.length; j++) {
              const b = bucket.all[j]!;
              if (b !== a && pathsOverlap(a.segs, b.segs)) {
                overlaps = true;
                break;
              }
            }
          } else {
            const segAtPivot = a.segs[bucket.pivot]!;
            for (let j = 0; j < bucket.dynAtPivot.length; j++) {
              const b = bucket.dynAtPivot[j]!;
              if (b !== a && pathsOverlap(a.segs, b.segs)) {
                overlaps = true;
                break;
              }
            }
            if (!overlaps) {
              const sameStatic = bucket.staticAtPivot.get(segAtPivot);
              if (sameStatic !== undefined && sameStatic.length > 1) {
                for (let j = 0; j < sameStatic.length; j++) {
                  const b = sameStatic[j]!;
                  if (b !== a && pathsOverlap(a.segs, b.segs)) {
                    overlaps = true;
                    break;
                  }
                }
              }
            }
          }
        }
      }
      if (overlaps) continue;
    }
    out.push({ path: a.path, method: a.method, route: a.route, names });
  }
  return out;
}

const UNMATCHED = new Map<string, RouteInfo>();
const unmatchedInfo = (method: HttpMethod): RouteInfo => {
  let r = UNMATCHED.get(method);
  if (!r) {
    r = Object.freeze({
      method,
      path: "",
      controller: "",
      handler: "",
      module: "",
      metadata: EMPTY_META,
      sse: false,
    });
    if (UNMATCHED.size < 32) UNMATCHED.set(method, r);
  }
  return r;
};
const tokenName = (t: InjectionToken<unknown>) =>
  typeof t === "function"
    ? t.name || "<anonymous class>"
    : typeof t === "symbol"
      ? (t.description ?? t.toString())
      : t;
const moduleLabel = (m: ModuleInput): string => {
  if (typeof m === "function") return m.name || "<anonymous>";
  if (m && typeof m === "object") {
    const own = (m as { name?: unknown }).name;
    if (typeof own === "string" && own) return own;
    const base = (m as { module?: unknown }).module;
    if (base !== undefined) return moduleLabel(base as ModuleInput);
  }
  return "<anonymous>";
};
const structuralPath = (p: string) =>
  p
    .split("/")
    .map((s) => (s.startsWith(":") ? ":*" : s))
    .join("/");
const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";
const isAsyncIterable = (v: unknown): v is AsyncIterable<unknown> =>
  typeof v === "object" && v !== null && Symbol.asyncIterator in v;
const unavailable = () =>
  new Response("Service Unavailable", {
    status: 503,
    headers: { connection: "close", "retry-after": "1" },
  });
const jsonErr = (status: number, body: string) => {
  const r = new Response(body, { status });
  r.headers.set("content-type", "application/json; charset=utf-8");
  return r;
};
const notFound = () => jsonErr(404, '{"statusCode":404,"message":"Not Found"}');
const fallback500 = () => jsonErr(500, '{"statusCode":500,"message":"Internal Server Error"}');
const checkPort = (p: number) => {
  if (!Number.isInteger(p) || p < 0 || p > 65_535)
    throw new HttpDefinitionError("HTTP port must be an integer between 0 and 65535.");
};
const isBodyInit = (v: unknown): v is Bun.BodyInit =>
  typeof v === "string" ||
  v instanceof Uint8Array ||
  v instanceof ArrayBuffer ||
  ArrayBuffer.isView(v) ||
  v instanceof FormData ||
  v instanceof URLSearchParams ||
  v instanceof Blob ||
  v instanceof ReadableStream;

function toInjectRequest(input: Request | string | InjectRequestOptions): {
  readonly request: Request;
  readonly remoteAddress?: string;
} {
  if (input instanceof Request) return { request: input };
  if (typeof input === "string") {
    return {
      request: new Request(
        /^https?:\/\//i.test(input)
          ? input
          : `http://localhost${input.startsWith("/") ? input : `/${input}`}`,
      ),
    };
  }
  const target = input.url ?? input.path ?? "/";
  const url = /^https?:\/\//i.test(target)
    ? new URL(target)
    : new URL(target.startsWith("/") ? target : `/${target}`, "http://localhost");
  if (input.query instanceof URLSearchParams)
    for (const [k, v] of input.query) url.searchParams.append(k, v);
  else if (input.query) {
    for (const [k, v] of Object.entries(input.query)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const x of v) url.searchParams.append(k, x);
      else url.searchParams.append(k, String(v));
    }
  }
  const headers = new Headers(input.headers);
  let body: Bun.BodyInit | undefined;
  const rawBody = input.json !== undefined ? input.json : input.body;
  if (rawBody !== undefined) {
    if (input.json === undefined && isBodyInit(rawBody)) body = rawBody;
    else {
      body = JSON.stringify(rawBody);
      if (!headers.has("content-type"))
        headers.set("content-type", "application/json; charset=utf-8");
    }
  }
  return {
    request: new Request(url.href, {
      method: (input.method ?? "GET").toUpperCase(),
      headers,
      ...(body === undefined ? {} : { body }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
    remoteAddress: input.remoteAddress,
  };
}

const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");
const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
export const ATTACH_HTTP_APP = Symbol("sunx.http.attachApp");

interface AsyncSettleSlot {
  ctx: RequestContext | undefined;
  route: RouteRuntime | undefined;
  free: AsyncSettleSlot | undefined;
  readonly onFastOk: (val: unknown) => Response | Promise<Response>;
  readonly onChainOk: (r: Response) => Response | Promise<Response>;
  readonly onErr: (err: unknown) => Promise<Response>;
}
interface AutoMiddlewareMeta {
  readonly enabled: boolean;
  readonly order?: number;
}

export class HttpServer {
  readonly #options: HttpModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #logger: Logger;
  readonly #ownerModule: ModuleInput | undefined;
  readonly #prefix: string | undefined;
  readonly #trustedProxies: CompiledTrustedProxies;
  #errorFilter: ErrorFilter | undefined;
  readonly #timeout: number;
  readonly #responseMode: ResponseSchemaMode;
  readonly #drainDelay: number;
  readonly #shutdownTimeout: number;
  readonly #tracker = new RequestTracker<RequestContext>();
  #socketContexts:
    | Map<ServerWebSocket<GatewaySocketData>, SocketContext & { dispose(): Promise<void> }>
    | undefined;
  #pendingSocketCleanups: Set<Promise<void>> | undefined;
  #streams: Map<SseStream, RequestContext> | undefined;
  readonly #extraMiddleware: MiddlewareInput[] = [];
  readonly #telemetryMiddleware: HttpMiddleware[] = [];
  #telemetrySources: Set<unknown> | undefined;
  #drainAllowedPaths: Set<string> | undefined;
  readonly #serverRef: { current: Server<GatewaySocketData> | undefined } = { current: undefined };
  #server: Server<GatewaySocketData> | undefined;
  #state: HttpServerState = "idle";
  #draining = false;
  #starting: Promise<void> | undefined;
  #compiling: Promise<void> | undefined;
  #compiled = false;
  #drainRequested = false;
  #routes: readonly RouteInfo[] = [];
  #runtimes: readonly RouteRuntime[] = [];
  #gatewayRuntimes: readonly GatewayRuntime[] = [];
  #routeMatcher: CompiledRouteMatcher<RouteRuntime> = EMPTY_ROUTE_MATCHER;
  #unmatchedChain: MiddlewareHandler | undefined;
  #unmatchedBodyLimit = false;
  #fallbackModuleRef: ModuleRef | undefined;
  #shutdown: Promise<void> | undefined;
  #url: string | undefined;
  #port: number | undefined;
  #requestedPort: number;
  #app: unknown = undefined;
  #closeApp: (() => Promise<void>) | undefined = undefined;
  #freeSettle: AsyncSettleSlot | undefined = undefined;
  #freeSettleSize = 0;

  constructor(
    options: HttpModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    ownerModule?: ModuleInput,
  ) {
    assertOptionKeys("HttpModule", options, [
      "imports",
      "prefix",
      "controllers",
      "gateways",
      "middleware",
      "modules",
      "server",
      "shutdown",
      "onError",
      "timeout",
      "responseMode",
    ]);
    if (options.server !== undefined) {
      assertOptionKeys("HttpModule.server", options.server, [
        "port",
        "hostname",
        "reusePort",
        "tls",
        "idleTimeout",
        "maxRequestBodySize",
        "development",
        "trustedProxies",
      ]);
    }
    if (options.shutdown !== undefined) {
      assertOptionKeys("HttpModule.shutdown", options.shutdown, [
        "drainDelay",
        "timeout",
        "allowDuringDrain",
      ]);
    }
    const timeout = options.timeout ?? 30_000;
    const shutdownTimeout = options.shutdown?.timeout ?? 10_000;
    const drainDelay = options.shutdown?.drainDelay ?? 0;
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new HttpDefinitionError("timeout must be a non-negative number.");
    if (!Number.isFinite(shutdownTimeout) || shutdownTimeout <= 0)
      throw new HttpDefinitionError("shutdown.timeout must be a positive number.");
    if (!Number.isFinite(drainDelay) || drainDelay < 0)
      throw new HttpDefinitionError("shutdown.drainDelay must be a non-negative number.");
    if (
      options.shutdown?.allowDuringDrain !== undefined &&
      typeof options.shutdown.allowDuringDrain !== "function"
    ) {
      throw new HttpDefinitionError("shutdown.allowDuringDrain must be a function.");
    }
    if (options.server?.port !== undefined) checkPort(options.server.port);
    if (options.server?.reusePort !== undefined && typeof options.server.reusePort !== "boolean") {
      throw new HttpDefinitionError("HttpModule.server.reusePort must be a boolean.");
    }
    if (options.prefix !== undefined && typeof options.prefix !== "string") {
      throw new HttpDefinitionError("HttpModuleOptions.prefix must be a string.");
    }
    const responseMode = options.responseMode ?? "strip";
    if (responseMode !== "strip" && responseMode !== "validate" && responseMode !== "none") {
      throw new HttpDefinitionError(
        'HttpModuleOptions.responseMode must be "strip", "validate", or "none".',
      );
    }
    const normPrefix = options.prefix ? normalizePrefix(options.prefix) : undefined;
    this.#options = options;
    this.#modules = modules;
    this.#logger = logger;
    this.#ownerModule = ownerModule;
    this.#requestedPort = options.server?.port ?? 3000;
    this.#prefix = normPrefix === "/" ? undefined : normPrefix;
    this.#trustedProxies = compileTrustedProxies(options.server?.trustedProxies);
    this.#timeout = timeout;
    this.#responseMode = responseMode;
    this.#drainDelay = drainDelay;
    this.#shutdownTimeout = shutdownTimeout;
  }

  get [TELEMETRY_KIND](): string {
    return "http";
  }
  get app(): unknown {
    return this.#app;
  }
  /** @internal 供 `HttpFactory.create()` 挂载应用句柄与幂等 `close()`，避免对实例执行 `Object.defineProperty`。 */
  [ATTACH_HTTP_APP](app: unknown, close: () => Promise<void>): void {
    this.#app = app;
    this.#closeApp = close;
  }
  close(): Promise<void> {
    return this.#closeApp !== undefined ? this.#closeApp() : this.dispose();
  }

  get requestedPort(): number {
    return this.#requestedPort;
  }
  get state(): HttpServerState {
    return this.#state;
  }
  get draining(): boolean {
    return this.#state === "draining";
  }
  get url(): string | undefined {
    return this.#url;
  }
  get port(): number | undefined {
    return this.#port;
  }
  get prefix(): string | undefined {
    return this.#prefix;
  }
  get routes(): readonly RouteInfo[] {
    return this.#routes;
  }
  get gatewayPaths(): readonly string[] {
    return this.#gatewayRuntimes.map((g) => g.path);
  }
  get activeRequests(): number {
    return this.#tracker.size;
  }

  use(...middlewares: readonly MiddlewareInput[]): this {
    if (this.#state !== "idle" || this.#compiled || this.#compiling !== undefined) {
      throw new HttpDefinitionError(
        `Cannot register middleware after routes have been compiled or in state "${this.#state}".`,
      );
    }
    this.#extraMiddleware.push(...middlewares);
    return this;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在编译前动态挂载最外层 HTTP 中间件，按 source 去重。 */
  [TELEMETRY_ATTACH](middleware: HttpMiddleware): void {
    if (this.#state !== "idle" || this.#compiled || this.#compiling !== undefined) {
      throw new HttpDefinitionError(
        `Cannot attach telemetry middleware after routes have been compiled or in state "${this.#state}".`,
      );
    }
    if (!middleware || typeof middleware.handle !== "function") {
      throw new HttpDefinitionError("Telemetry middleware must implement handle().");
    }
    const source = (middleware as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = (this.#telemetrySources ??= new Set());
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#telemetryMiddleware.includes(middleware)) {
      return;
    }
    this.#telemetryMiddleware.push(middleware);
  }

  /** 仅编译路由、中间件与网关（不绑定 TCP 端口）；幂等，后续 `onApplicationReady()` 直接复用。 */
  async bootstrap(): Promise<void> {
    if (this.#state === "stopped") {
      throw new HttpDefinitionError('Cannot bootstrap HTTP server in state "stopped".');
    }
    await this.#ensureCompiled();
  }

  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number {
    return this.#server ? this.#server.publish(topic, data as never, compress) : 0;
  }

  fetch(input: Request | string | InjectRequestOptions): Promise<Response> {
    if (this.#state === "stopped")
      return Promise.reject(new HttpDefinitionError('Cannot handle request in state "stopped".'));
    if (this.#compiled && input instanceof Request) {
      const m = input.method;
      if (m.length !== 4 || m === "POST" || m.toUpperCase() !== "HEAD") {
        try {
          const res = this.#dispatch(input as BunRequest, undefined, undefined, m);
          return res instanceof Promise ? res : Promise.resolve(res);
        } catch (err) {
          return Promise.reject(err);
        }
      }
    }
    return this.#fetchSlow(input);
  }

  async #fetchSlow(input: Request | string | InjectRequestOptions): Promise<Response> {
    await this.#ensureCompiled();
    const { request, remoteAddress } = toInjectRequest(input);
    const res = await this.#dispatch(request as BunRequest, undefined, remoteAddress);
    if (request.method.toUpperCase() !== "HEAD" || !res.body) return res;
    void res.body.cancel().catch(() => undefined);
    return new Response(null, res);
  }

  #dispatch(
    request: BunRequest,
    server?: Server<GatewaySocketData>,
    remoteAddress?: string,
    knownMethod?: string,
  ): Response | Promise<Response> {
    const path = extractPathname(request.url);
    let method = knownMethod ?? request.method;
    let route = matchRouteFast(this.#routeMatcher, method, path);
    if (route === undefined) {
      const upper = method.toUpperCase();
      if (upper !== method) {
        method = upper;
        route = matchRouteFast(this.#routeMatcher, method, path);
      }
    }
    if (route === undefined && method === "HEAD")
      route = matchRouteFast(this.#routeMatcher, "GET", path);
    if (route === undefined)
      return this.#handleUnmatched(request, method as HttpMethod, path, server, remoteAddress);
    const params = lastMatchedParams;
    if (params !== undefined) {
      try {
        (request as { params?: Record<string, string> }).params = params;
      } catch {
        /* native-route requests expose a read-only `params`; ctx.params uses `params` */
      }
    }
    return this.#handleRoute(
      route,
      request,
      method as HttpMethod,
      path,
      params,
      server,
      remoteAddress,
    );
  }

  setPort(port: number): void {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot change the HTTP port in state "${this.#state}".`);
    checkPort(port);
    this.#requestedPort = port;
  }

  async onApplicationReady(): Promise<void> {
    if (this.#state !== "idle")
      throw new HttpDefinitionError(`Cannot start HTTP server in state "${this.#state}".`);
    this.#state = "starting";
    const startP = this.#start();
    const settled = startP.then(
      () => undefined,
      () => undefined,
    );
    this.#starting = settled;
    try {
      await startP;
      this.#state = this.#drainRequested ? "draining" : "listening";
      this.#draining = this.#drainRequested;
    } catch (cause) {
      this.#state = "stopped";
      throw cause;
    } finally {
      if (this.#starting === settled) this.#starting = undefined;
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.drain();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  async dispose(): Promise<void> {
    if (this.#shutdown) await this.#shutdown.catch(() => undefined);
    else if (this.#starting) await this.#starting;
    const server = this.#server;
    this.#server = this.#serverRef.current = undefined;
    if (server) await this.#forceStop(server);
    await this.#teardown(new Error("HTTP server disposed"), "server disposed", true);
  }

  drain(): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    if (this.#state === "idle" || this.#state === "stopped") return Promise.resolve();
    this.#drainRequested = true;
    this.#draining = true;
    this.#tracker.draining = true;
    this.#state = "draining";
    const pendingStart = this.#starting;
    return (this.#shutdown = (async () => {
      if (pendingStart) await pendingStart;
      await this.#drainInternal();
    })());
  }

  async #teardown(
    reason: Error,
    socketReason: string,
    includePendingCleanups: boolean,
  ): Promise<void> {
    if (this.#streams?.size) {
      for (const [stream, ctx] of [...this.#streams]) {
        ctx.abort(reason);
        stream.close();
      }
      this.#streams.clear();
    }
    if (includePendingCleanups) this.#closeSockets(socketReason);
    const contexts = [
      ...(this.#socketContexts ? this.#socketContexts.values() : []),
      ...this.#tracker.active(),
    ];
    const cleanups =
      includePendingCleanups && this.#pendingSocketCleanups ? [...this.#pendingSocketCleanups] : [];
    this.#socketContexts?.clear();
    this.#tracker.disposed = true;
    this.#tracker.clear();
    this.#pendingSocketCleanups?.clear();
    await Promise.allSettled([...contexts.map((c) => Promise.resolve(c.dispose())), ...cleanups]);
    this.#server = this.#serverRef.current = this.#url = this.#port = undefined;
    this.#draining = false;
    this.#state = "stopped";
  }

  #closeSockets(reason: string): void {
    if (!this.#socketContexts?.size) return;
    for (const s of [...this.#socketContexts.keys()]) {
      try {
        s.close(1001, reason);
      } catch {
        /* closed */
      }
    }
  }

  #ensureCompiled(): Promise<void> {
    if (this.#compiled) return Promise.resolve();
    if (this.#compiling) return this.#compiling;
    const task = this.#compile().then(
      () => {
        this.#compiled = true;
      },
      (err) => {
        if (this.#compiling === task) this.#compiling = undefined;
        throw err;
      },
    );
    return (this.#compiling = task);
  }

  async #compile(): Promise<void> {
    const refs = new Map<ModuleInput, ModuleRef>();
    const modRef = (def: ModuleInput): ModuleRef => {
      let r = refs.get(def);
      if (!r) refs.set(def, (r = this.#modules.module(def)));
      return r;
    };
    for (const mod of this.#options.modules ?? []) {
      try {
        modRef(mod);
      } catch (cause) {
        throw new HttpDefinitionError(
          `HttpModuleOptions.modules contains "${moduleLabel(mod)}", which is not part of the application graph. Import it in the root module or add it to HttpModuleOptions.imports.`,
          { cause },
        );
      }
    }
    const classProviders = this.#modules.classProviders();
    this.#errorFilter = await this.#resolveErrorFilter(classProviders);
    const classModules = indexClassProviderModules(classProviders);
    const resolveMod = (
      token: InjectionToken,
      explicit: ModuleInput | undefined,
      role: string,
    ): ModuleInput => {
      if (explicit !== undefined) return explicit;
      const list = classModules.get(token);
      if (!list?.length) {
        throw new HttpDefinitionError(
          `Cannot infer module for ${role} "${tokenName(token)}"; declare it as a class Provider or pass an explicit module.`,
        );
      }
      if (list.length > 1) {
        throw new HttpDefinitionError(
          `Ambiguous module for ${role} "${tokenName(token)}": declared in ${list.map(moduleLabel).join(", ")}. Pass an explicit module.`,
        );
      }
      return list[0]!;
    };

    const controllers: ControllerEntry[] = (this.#options.controllers ?? []).map((x) =>
      typeof x === "object" && x !== null ? x : { controller: x },
    );
    const gatewayEntries: GatewayEntry[] = (this.#options.gateways ?? []).map((x) =>
      typeof x === "object" && x !== null ? x : { gateway: x },
    );
    const scanAll =
      this.#options.modules === undefined &&
      this.#options.controllers === undefined &&
      this.#options.gateways === undefined;
    const discMods = scanAll ? undefined : new Set(this.#options.modules ?? []);
    if (scanAll || discMods!.size > 0) {
      const seenC = new Set(controllers.map((e) => e.controller));
      const seenG = new Set(gatewayEntries.map((e) => e.gateway));
      for (const d of classProviders) {
        if (discMods !== undefined && !discMods.has(d.module)) continue;
        const tok = d.token as InjectionToken<object>;
        if (!seenC.has(tok) && getControllerMetadata(d.ctor)) {
          seenC.add(tok);
          controllers.push(scanAll ? { controller: tok } : { controller: tok, module: d.module });
        }
        if (!seenG.has(tok) && getGatewayMetadata(d.ctor)) {
          seenG.add(tok);
          gatewayEntries.push(scanAll ? { gateway: tok } : { gateway: tok, module: d.module });
        }
      }
    }

    const mwFor = (list: readonly MiddlewareInput[] | undefined) =>
      this.#resolveMiddleware(modRef, resolveMod, classModules, list);
    const explicitGlobalInputs = [...(this.#options.middleware ?? []), ...this.#extraMiddleware];
    const explicitGlobalMw = await mwFor(explicitGlobalInputs);
    const explicitSet = new Set<HttpMiddleware>(explicitGlobalMw);
    const explicitSources = new Set<unknown>();
    for (const mw of explicitGlobalMw) {
      const source = (mw as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      if (source !== undefined) explicitSources.add(source);
    }
    const dedupedTelemetryMw = this.#telemetryMiddleware.filter((mw) => {
      if (explicitSet.has(mw)) return false;
      const source = (mw as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      return source === undefined || !explicitSources.has(source);
    });
    const explicitTokens = new Set<InjectionToken>();
    for (const inp of explicitGlobalInputs) {
      if (typeof inp === "function" || typeof inp === "string" || typeof inp === "symbol") {
        explicitTokens.add(inp as InjectionToken);
      } else if (inp && typeof inp === "object" && "middleware" in inp) {
        explicitTokens.add((inp as MiddlewareEntry).middleware);
      }
    }
    const autoCandidates: Array<{ readonly mw: HttpMiddleware; readonly order: number }> = [];
    for (const d of classProviders) {
      const classMeta = Object.getOwnPropertyDescriptor(d.ctor, AUTO_MIDDLEWARE)?.value as
        Partial<AutoMiddlewareMeta> | undefined;
      if (!classMeta || typeof classMeta !== "object" || classMeta.enabled !== true) continue;
      if (explicitTokens.has(d.token) || explicitTokens.has(d.ctor as InjectionToken)) continue;
      const inst = await modRef(d.module).resolve(d.token);
      if (!inst || typeof (inst as HttpMiddleware).handle !== "function") continue;
      const mwInst = inst as HttpMiddleware;
      if (explicitSet.has(mwInst)) continue;
      const instMeta = Object.getOwnPropertyDescriptor(mwInst, AUTO_MIDDLEWARE)?.value as
        Partial<AutoMiddlewareMeta> | undefined;
      if (instMeta?.enabled === false) continue;
      explicitSet.add(mwInst);
      const order =
        typeof instMeta?.order === "number"
          ? instMeta.order
          : typeof classMeta.order === "number"
            ? classMeta.order
            : 1000;
      autoCandidates.push({ mw: mwInst, order });
    }
    autoCandidates.sort((a, b) => a.order - b.order);
    const globalMw = [
      ...dedupedTelemetryMw,
      ...explicitGlobalMw,
      ...autoCandidates.map((c) => c.mw),
    ];
    this.#drainAllowedPaths?.clear();
    for (const mw of globalMw) {
      const lp = (mw as HealthCheckMiddleware)[HEALTH_LIVENESS_PATH];
      if (typeof lp === "string" && lp)
        (this.#drainAllowedPaths ??= new Set()).add(normalizePrefix(lp));
    }

    const runtimes: RouteRuntime[] = [];
    const routeKeys = new Map<string, RouteInfo>();
    const routeStruct = new Set<string>();
    for (const entry of controllers) {
      const ref = modRef(resolveMod(entry.controller, entry.module, "controller"));
      const ctrl = await ref.resolve(entry.controller);
      if (!ctrl || typeof ctrl !== "object")
        throw new HttpDefinitionError("Controller must resolve to an object.");
      const entryMw = await mwFor(entry.middleware);
      const name = tokenName(entry.controller);
      const discovered = discoverController(ctrl, {
        controllerName: name,
        moduleName: ref.name,
        prefix: this.#prefix,
      });
      const classMw = discovered[0]?.classMiddleware.length
        ? await mwFor(discovered[0].classMiddleware)
        : [];
      const baseMw = [...globalMw, ...entryMw, ...classMw];
      for (const route of discovered) {
        const sp = structuralPath(route.info.path);
        const sk = `${route.info.method} ${sp}`;
        const dup = routeKeys.get(sk);
        if (dup) {
          const ex = `${route.info.method} ${route.info.path}`;
          throw new HttpDefinitionError(
            dup.path === route.info.path
              ? `Route collision: ${ex} is declared by ${dup.controller}.${dup.handler} and ${name}.${route.info.handler}.`
              : `Route collision: ${ex} conflicts with ${dup.method} ${dup.path} (declared by ${dup.controller}.${dup.handler} and ${name}.${route.info.handler}).`,
          );
        }
        routeKeys.set(sk, route.info);
        routeStruct.add(sp);
        const routeMw = route.methodMiddleware.length
          ? [...baseMw, ...(await mwFor(route.methodMiddleware))]
          : baseMw;
        validateRouteMiddleware(route.info, routeMw);
        runtimes.push(
          this.#routeRuntime(
            ref,
            route,
            routeMw.filter((m) => appliesToRoute(m, route.info.method, route.info.path)),
            route.timeoutMs,
          ),
        );
      }
    }

    const gateways: GatewayRuntime[] = [];
    const gwPaths = new Set<string>();
    for (const entry of gatewayEntries) {
      const ref = modRef(resolveMod(entry.gateway, entry.module, "gateway"));
      const inst = await ref.resolve(entry.gateway);
      if (!inst || typeof inst !== "object")
        throw new HttpDefinitionError("Gateway must resolve to an object.");
      const gw = discoverGateway(inst, tokenName(entry.gateway), ref, ref.name);
      const sp = structuralPath(gw.path);
      if (gwPaths.has(sp)) throw new HttpDefinitionError(`Gateway path collision: ${gw.path}.`);
      if (routeStruct.has(sp))
        throw new HttpDefinitionError(`Gateway path ${gw.path} conflicts with an HTTP route.`);
      gwPaths.add(sp);
      gateways.push(gw);
    }

    let fb: ModuleRef | undefined;
    if (this.#ownerModule !== undefined) {
      try {
        fb = modRef(this.#ownerModule);
      } catch {
        /* standalone */
      }
    }
    this.#fallbackModuleRef = fb ?? refs.values().next().value;
    this.#unmatchedBodyLimit = usesBodyLimit(globalMw);
    this.#unmatchedChain =
      globalMw.length === 0 && this.#options.onError === undefined
        ? undefined
        : composeMiddleware(globalMw, (ctx) =>
            this.#mapError(new HttpError(404, "Not Found"), ctx),
          );
    this.#routes = Object.freeze(runtimes.map((r) => r.info));
    this.#runtimes = Object.freeze(runtimes);
    this.#gatewayRuntimes = Object.freeze(gateways);
    this.#routeMatcher = compileRouteMatcher(runtimes);
  }

  async #start(): Promise<void> {
    await this.#ensureCompiled();
    const tableMap = new Map<string, Map<string, BunRouteHandler>>();
    for (const { path, method, route } of nativeRoutes(this.#runtimes)) {
      let byMethod = tableMap.get(path);
      if (byMethod === undefined) {
        byMethod = new Map();
        tableMap.set(path, byMethod);
      }
      byMethod.set(method, this.#nativeHandler(route, method));
    }
    for (let gwId = 0; gwId < this.#gatewayRuntimes.length; gwId++) {
      const gw = this.#gatewayRuntimes[gwId]!;
      let byMethod = tableMap.get(gw.path);
      if (byMethod === undefined) {
        byMethod = new Map();
        tableMap.set(gw.path, byMethod);
      }
      byMethod.set("GET", (req, srv) => this.#upgrade(gw, gwId, req, srv));
    }
    const hasTable = tableMap.size > 0;
    const table: Record<string, Record<string, BunRouteHandler>> | undefined = hasTable
      ? Object.fromEntries(Array.from(tableMap, ([p, methods]) => [p, Object.fromEntries(methods)]))
      : undefined;
    const s: HttpServerSettings = this.#options.server ?? {};
    const hasGw = this.#gatewayRuntimes.length > 0;
    this.#server = Bun.serve<GatewaySocketData>({
      port: this.#requestedPort,
      ...(s.hostname === undefined ? {} : { hostname: s.hostname }),
      ...(s.reusePort === undefined ? {} : { reusePort: s.reusePort }),
      ...(s.tls === undefined ? {} : { tls: s.tls }),
      ...(s.idleTimeout === undefined ? {} : { idleTimeout: s.idleTimeout }),
      ...(s.maxRequestBodySize === undefined ? {} : { maxRequestBodySize: s.maxRequestBodySize }),
      ...(s.development === undefined ? {} : { development: s.development }),
      ...(table !== undefined ? { routes: table as never } : {}),
      ...(hasGw ? { websocket: this.#websocketHandler() as never } : {}),
      fetch: this.#dispatch.bind(this) as never,
    });
    this.#serverRef.current = this.#server;
    this.#url = this.#server.url.href;
    this.#port = this.#server.port;
    this.#logger.info("HTTP server listening", {
      event: "http.server.listening",
      url: this.#url,
      routes: this.#routes.map((r) => `${r.method} ${r.path}`),
      gateways: this.#gatewayRuntimes.map((g) => g.path),
    });
  }

  #failNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    err: unknown,
  ): Response | Promise<Response> {
    return this.#beginFail(
      this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined),
      route.timeoutMs,
      false,
      err,
    );
  }

  #finishNativeZero(
    route: RouteRuntime,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
    res: unknown,
  ): Response | Promise<Response> {
    if (!isThenable(res) && !(res instanceof SseStream)) {
      try {
        return normalizeResult(
          res as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this.#failNativeZero(route, req, srv, err);
      }
    }
    const ctx = this.#newCtx(route, req, req.method as HttpMethod, undefined, srv, undefined);
    if (res instanceof Promise) {
      this.#tracker.beginFast(ctx);
      return route.timeoutMs > 0
        ? this.#settleFastWithTimeout(res, route, ctx, route.timeoutMs)
        : this.#settleFast(res, route, ctx);
    }
    return isThenable(res)
      ? this.#startAsyncFast(route, ctx, res, false)
      : this.#finishSync(route, ctx, res, false);
  }

  #finishNativeFast(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
  ): Response | Promise<Response> {
    if (res instanceof Promise) {
      this.#tracker.beginFast(ctx);
      return route.timeoutMs > 0
        ? this.#settleFastWithTimeout(res, route, ctx, route.timeoutMs)
        : this.#settleFast(res, route, ctx);
    }
    if (!isThenable(res) && !(res instanceof SseStream) && ctx.fastClose()) {
      try {
        return normalizeResult(
          res as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        );
      } catch (err) {
        return this.#beginFail(ctx, route.timeoutMs, false, err);
      }
    }
    return isThenable(res)
      ? this.#startAsyncFast(route, ctx, res, false)
      : this.#finishSync(route, ctx, res, false);
  }

  /**
   * Builds a route-specialized handler for Bun's native route table so hot paths avoid method FFI
   * checks (when unnecessary), `req.params` cloning, 7-arg dispatch hops, and extra closures.
   */
  #nativeHandler(route: RouteRuntime, method: HttpMethod): BunRouteHandler {
    const liveTpl = route.liveTpl;

    // Tier 1: zero-arg fast route (e.g. GET /json) — cannot read ctx.method; Bun strips HEAD body natively.
    if (route.invokeZero !== undefined) {
      const invokeZero = route.invokeZero;
      return (req, srv) => {
        if (this.#draining)
          return this.#handleRoute(route, req, req.method as HttpMethod, undefined, undefined, srv);
        let res: unknown;
        try {
          res = invokeZero();
        } catch (err) {
          return this.#failNativeZero(route, req, srv, err);
        }
        return res instanceof Response ? res : this.#finishNativeZero(route, req, srv, res);
      };
    }

    // Tier 2: fast route with HttpContext (e.g. GET /users/:id, POST /echo).
    // Native GET templates read `ctx.method` lazily from `req.method`, avoiding per-request FFI checks.
    if (route.fast) {
      const invoke = route.invoke;
      return (req, srv) => {
        if (this.#draining)
          return this.#handleRoute(
            route,
            req,
            method === "GET" ? (req.method as HttpMethod) : method,
            undefined,
            undefined,
            srv,
          );
        const ctx = new RequestContext(req, liveTpl);
        let res: unknown;
        try {
          res = invoke(ctx);
        } catch (err) {
          return this.#beginFail(ctx, route.timeoutMs, false, err);
        }
        return res instanceof Response && ctx.fastClose()
          ? res
          : this.#finishNativeFast(route, ctx, res);
      };
    }

    // Tier 3: middleware / schema / SSE route (e.g. GET /mw).
    const chain = route.chain!;
    const timeoutMs = route.timeoutMs;
    const capBody = route.captureBodyLength;
    return (req, srv) => {
      if (this.#draining)
        return this.#handleRoute(
          route,
          req,
          method === "GET" ? (req.method as HttpMethod) : method,
          undefined,
          undefined,
          srv,
        );
      const ctx = capBody
        ? new RequestContext(req, liveTpl, undefined, undefined, true)
        : new RequestContext(req, liveTpl);
      this.#tracker.beginFast(ctx);
      try {
        const res = chain(ctx);
        if (res instanceof Response) {
          if (ctx.fastClose()) {
            this.#tracker.finish(ctx);
            return res;
          }
          const done = this.#finalize(ctx, ctx.applyCookies(res));
          return timeoutMs > 0 && done instanceof Promise
            ? this.#withTimeout(done, ctx, timeoutMs)
            : done;
        }
        return timeoutMs > 0
          ? this.#settleChainWithTimeout(res, ctx, timeoutMs)
          : this.#settleChain(res, ctx);
      } catch (err) {
        const work = this.#finishError(ctx, err);
        return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
      }
    };
  }

  async #resolveErrorFilter(cps: readonly ClassProviderDescriptor[]): Promise<ErrorFilter> {
    const h = this.#options.onError;
    if (h === undefined) return (this.#errorFilter ??= new ErrorFilter(this.#logger));
    if (!isErrorFilterClass(h))
      throw new HttpDefinitionError(
        "onError must be an ErrorFilter class registered as a class Provider.",
      );
    const mods = findClassProviderModules(cps, h, { matchConstructor: true });
    const label = h.name || "<anonymous>";
    if (!mods.length)
      throw new HttpDefinitionError(
        `onError filter "${label}" must be registered as a class Provider in an imported module.`,
      );
    if (mods.length > 1)
      throw new HttpDefinitionError(
        `Ambiguous module for onError filter "${label}": declared in ${mods.map(moduleLabel).join(", ")}. Register it in exactly one module.`,
      );
    const desc =
      cps.find((c) => c.module === mods[0] && c.token === h) ??
      cps.find((c) => c.module === mods[0] && c.ctor === h)!;
    const inst = await this.#modules.module(desc.module).resolve(desc.token);
    if (!(inst instanceof ErrorFilter))
      throw new HttpDefinitionError(
        `onError filter "${label}" must resolve to an ErrorFilter instance.`,
      );
    return inst;
  }

  #routeRuntime(
    moduleRef: ModuleRef,
    route: DiscoveredRoute,
    mw: readonly HttpMiddleware[],
    timeoutMs: number | undefined,
  ): RouteRuntime {
    const timeout = route.sse ? 0 : (timeoutMs ?? this.#timeout);
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new HttpDefinitionError("Route timeout must be a non-negative number.");
    const schemas = route.schemas;
    assertRouteSchemas(schemas);
    const hasInputSchema = !!(
      schemas &&
      (schemas.params || schemas.query || schemas.headers || schemas.body)
    );
    const isSse = route.sse;
    const handlerFn = route.handler;
    const zeroArgFn = route.zeroArgHandler;
    const status = route.info.status;
    const defaultStatus = isSse ? 200 : defaultStatusFor(route.info.method);
    const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
    const effectiveResponseMode = schemas?.responseMode ?? this.#responseMode;
    const compiledResponse = compileResponseProcessor(
      schemas?.response,
      effectiveResponseMode,
      status,
      defaultStatus,
      isSse,
    );
    const syncResponseSerializer = compiledResponse?.syncSerializer;
    const asyncResponseProcessor = compiledResponse?.processAndSerialize;
    const compiledValidator =
      hasInputSchema && schemas ? compileRouteValidator(schemas) : undefined;
    const fast = mw.length === 0 && !isSse && asyncResponseProcessor === undefined;
    let effectiveInvoke: (input: HttpContext) => unknown = handlerFn;
    if (fast && compiledValidator !== undefined) {
      if (zeroArgFn !== undefined) {
        const settleZero = (validated: PromiseLike<RouteInput>): Promise<unknown> =>
          Promise.resolve(validated).then(() => zeroArgFn());
        effectiveInvoke = (ctx) => {
          const validated = compiledValidator(ctx);
          return isThenable(validated) ? settleZero(validated) : zeroArgFn();
        };
      } else {
        const settleInput = (
          validated: PromiseLike<RouteInput>,
          ctx: RequestContext,
        ): Promise<unknown> =>
          Promise.resolve(validated).then((inp) => handlerFn(createHandlerInput(ctx, inp)));
        effectiveInvoke = (ctx) => {
          const validated = compiledValidator(ctx);
          return isThenable(validated)
            ? settleInput(validated, ctx as RequestContext)
            : handlerFn(createHandlerInput(ctx as RequestContext, validated));
        };
      }
    }
    let chain: MiddlewareHandler | undefined;
    if (!fast) {
      const respond = (ctx: HttpContext, res: unknown): Response | Promise<Response> => {
        if (!isSse && res instanceof Response) return res;
        const out = isSse
          ? this.#prepareSse(res, ctx as RequestContext, preparedHeaders?.raw)
          : res instanceof SseStream
            ? this.#trackSse(res, ctx as RequestContext, preparedHeaders?.raw)
            : res;
        if (
          asyncResponseProcessor !== undefined &&
          !(out instanceof Response) &&
          !(out instanceof SseStream)
        ) {
          const resolvedStatus =
            out === null || out === undefined ? (status ?? 204) : (status ?? defaultStatus);
          if (resolvedStatus !== 204 && resolvedStatus !== 304) {
            const serialized = asyncResponseProcessor(out, resolvedStatus, ctx);
            if (isThenable(serialized)) {
              return Promise.resolve(serialized).then((body) =>
                body === null
                  ? normalizeResult(out as never, preparedHeaders, status, defaultStatus)
                  : buildSerializedJsonResponse(body, resolvedStatus, preparedHeaders),
              );
            }
            if (serialized !== null) {
              return buildSerializedJsonResponse(serialized, resolvedStatus, preparedHeaders);
            }
          }
        }
        return normalizeResult(
          out as never,
          preparedHeaders,
          status,
          defaultStatus,
          syncResponseSerializer,
        );
      };
      const catchRespond = (out: Promise<Response>, ctx: HttpContext): Promise<Response> =>
        out.catch((e) => this.#mapError(e, ctx));
      const finishRespond = (ctx: HttpContext, val: unknown): Response | Promise<Response> => {
        try {
          const out = respond(ctx, val);
          return out instanceof Promise ? catchRespond(out, ctx) : out;
        } catch (e) {
          return this.#mapError(e, ctx);
        }
      };
      const settleThenableRespond = (
        res: PromiseLike<unknown>,
        ctx: HttpContext,
      ): Promise<Response> =>
        Promise.resolve(res).then(
          (v) => finishRespond(ctx, v),
          (e) => this.#mapError(e, ctx),
        );
      if (!hasInputSchema && !isSse) {
        if (zeroArgFn !== undefined) {
          chain = composeMiddleware(mw, (ctx) => {
            try {
              const res = zeroArgFn();
              if (res instanceof Response) return res;
              return isThenable(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
            } catch (e) {
              return this.#mapError(e, ctx);
            }
          });
        } else {
          chain = composeMiddleware(mw, (ctx) => {
            try {
              const res = handlerFn(ctx);
              if (res instanceof Response) return res;
              return isThenable(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
            } catch (e) {
              return this.#mapError(e, ctx);
            }
          });
        }
      } else {
        const invokeAfterAsyncValidate = (
          validated: PromiseLike<RouteInput>,
          ctx: HttpContext,
        ): Promise<unknown> =>
          Promise.resolve(validated).then((inp) =>
            handlerFn(createHandlerInput(ctx as RequestContext, inp)),
          );
        chain = composeMiddleware(mw, (ctx) => {
          try {
            let res: unknown;
            if (compiledValidator !== undefined) {
              const validated = compiledValidator(ctx);
              res = isThenable(validated)
                ? invokeAfterAsyncValidate(validated, ctx)
                : handlerFn(createHandlerInput(ctx as RequestContext, validated));
            } else {
              res = handlerFn(ctx);
            }
            return isThenable(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
          } catch (e) {
            return this.#mapError(e, ctx);
          }
        });
      }
    }
    const liveTpl = createRouteContextTemplate(
      route.info,
      route.info.method,
      route.info.path,
      moduleRef,
      this.#serverRef,
      this.#trustedProxies,
      route.info.method === "GET",
      this.#tracker,
    );
    return new RouteRuntimeRecord(
      route.info,
      timeout,
      moduleRef,
      preparedHeaders,
      status,
      defaultStatus,
      syncResponseSerializer,
      chain,
      effectiveInvoke,
      fast && !hasInputSchema ? zeroArgFn : undefined,
      fast,
      !fast && usesBodyLimit(mw),
      liveTpl,
    );
  }

  async #resolveMiddleware(
    modRef: (d: ModuleInput) => ModuleRef,
    resolveMod: (t: InjectionToken, e: ModuleInput | undefined, r: string) => ModuleInput,
    classModules: ReadonlyMap<InjectionToken, readonly ModuleInput[]>,
    inputs: readonly MiddlewareInput[] | undefined,
  ): Promise<HttpMiddleware[]> {
    if (!inputs?.length) return [];
    const out: HttpMiddleware[] = [];
    for (const inp of inputs) {
      if (
        typeof inp === "object" &&
        inp !== null &&
        typeof (inp as Partial<HttpMiddleware>).handle === "function"
      ) {
        out.push(inp as HttpMiddleware);
        continue;
      }
      if (typeof inp === "function") {
        const proto = (inp as { prototype?: { handle?: unknown } }).prototype;
        if (
          !(proto && typeof proto.handle === "function") &&
          !classModules.has(inp as InjectionToken) &&
          !isEsClass(inp)
        ) {
          const fn = inp as HttpMiddlewareFn;
          out.push(
            fn.pathPrefix !== undefined
              ? { pathPrefix: fn.pathPrefix, handle: fn }
              : { handle: fn },
          );
          continue;
        }
      }
      let token: InjectionToken<HttpMiddleware>, explicit: ModuleInput | undefined;
      if (typeof inp === "object" && inp !== null && "middleware" in inp) {
        token = (inp as MiddlewareEntry).middleware;
        explicit = (inp as MiddlewareEntry).module;
      } else if (typeof inp === "function" || typeof inp === "string" || typeof inp === "symbol") {
        token = inp as InjectionToken<HttpMiddleware>;
      } else {
        throw new HttpDefinitionError(
          "Middleware entry must be an HttpMiddleware object, function, DI token, or { middleware, module? }.",
        );
      }
      const inst = await modRef(resolveMod(token, explicit, "middleware")).resolve(token);
      if (!inst || typeof (inst as HttpMiddleware).handle !== "function") {
        throw new HttpDefinitionError(`Middleware "${tokenName(token)}" must implement handle().`);
      }
      out.push(inst as HttpMiddleware);
    }
    return out;
  }

  #allowedDuringDrain(req: Request, method: HttpMethod, path: string): boolean {
    if (
      this.#drainAllowedPaths !== undefined &&
      this.#drainAllowedPaths.size > 0 &&
      (method === "GET" || method === "HEAD") &&
      this.#drainAllowedPaths.has(normalizePrefix(path))
    )
      return true;
    const pred = this.#options.shutdown?.allowDuringDrain;
    if (!pred) return false;
    try {
      return pred(req) === true;
    } catch {
      return false;
    }
  }

  #prepareSse(res: unknown, ctx: RequestContext, headers: Bun.HeadersInit | undefined): unknown {
    if (res instanceof Response) return res;
    const stream =
      res instanceof SseStream
        ? res
        : isAsyncIterable(res)
          ? SseStream.from(res as AsyncIterable<never>)
          : undefined;
    if (!stream)
      throw new HttpError(500, "SSE handler must return SseStream, AsyncIterable or Response.");
    return this.#trackSse(stream, ctx, headers);
  }

  #trackSse(
    stream: SseStream,
    ctx: RequestContext,
    headers: Bun.HeadersInit | undefined,
  ): Response {
    ctx.deferDispose();
    const streams = (this.#streams ??= new Map<SseStream, RequestContext>());
    streams.set(stream, ctx);
    stream.onClose(() => {
      streams.delete(stream);
      if (!ctx.signal.aborted) ctx.abort(new Error("SSE stream closed"));
      this.#logDispose(ctx.dispose());
    });
    return stream.toResponse(headers);
  }

  #logDispose(p: Promise<void> | undefined): void {
    if (p)
      void p.catch((c) =>
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        }),
      );
  }

  #handleUnmatched(
    req: BunRequest,
    method: HttpMethod,
    path: string,
    srv: Server<GatewaySocketData> | undefined,
    ip?: string,
  ): Response | Promise<Response> {
    const draining = this.#state === "draining" || this.#tracker.draining;
    const allow = draining ? this.#allowedDuringDrain(req, method, path) : false;
    if (draining && !allow) return unavailable();
    if (!this.#unmatchedChain) return notFound();
    const ctx = new RequestContext(req, unmatchedInfo(method), this.#fallbackModuleRef, {
      method,
      path,
      server: srv,
      remoteAddress: ip,
      trustedProxies: this.#trustedProxies,
      captureTransportBodyLength: this.#unmatchedBodyLimit,
    });
    return this.#runChain(this.#unmatchedChain, ctx, this.#timeout, allow);
  }

  #newCtx(
    route: RouteRuntime,
    req: BunRequest,
    method: HttpMethod,
    params: Record<string, string> | undefined,
    srv: Server<GatewaySocketData> | undefined,
    ip: string | undefined,
  ): RequestContext {
    let tpl: RouteContextTemplate;
    if (method === route.info.method) {
      tpl =
        srv !== undefined
          ? route.liveTpl
          : (route.injectTpl ??= createRouteContextTemplate(
              route.info,
              route.info.method,
              route.info.path,
              route.moduleRef,
              undefined,
              this.#trustedProxies,
              false,
              this.#tracker,
            ));
    } else if (srv !== undefined) {
      tpl =
        route.liveHeadTpl ??
        (route.liveHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          this.#serverRef,
          this.#trustedProxies,
          false,
          this.#tracker,
        ));
    } else {
      tpl =
        route.injectHeadTpl ??
        (route.injectHeadTpl = createRouteContextTemplate(
          route.info,
          method,
          route.info.path,
          route.moduleRef,
          undefined,
          this.#trustedProxies,
          false,
          this.#tracker,
        ));
    }
    return new RequestContext(req, tpl, params, ip, route.captureBodyLength);
  }

  #handleRoute(
    route: RouteRuntime,
    req: BunRequest,
    method: HttpMethod,
    path: string | undefined,
    params: Record<string, string> | undefined,
    srv: Server<GatewaySocketData> | undefined,
    ip?: string,
  ): Response | Promise<Response> {
    const draining = this.#draining;
    const allow = draining
      ? this.#allowedDuringDrain(req, method, path ?? extractPathname(req.url))
      : false;
    if (draining && !allow) return unavailable();

    const invokeZero = route.invokeZero;
    if (invokeZero !== undefined) {
      let res: unknown;
      try {
        res = invokeZero();
      } catch (err) {
        return this.#beginFail(
          this.#newCtx(route, req, method, params, srv, ip),
          route.timeoutMs,
          allow,
          err,
        );
      }
      if (res instanceof Response) return res;
      if (!isThenable(res) && !(res instanceof SseStream)) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this.#beginFail(
            this.#newCtx(route, req, method, params, srv, ip),
            route.timeoutMs,
            allow,
            err,
          );
        }
      }
      const ctx = this.#newCtx(route, req, method, params, srv, ip);
      return isThenable(res)
        ? this.#startAsyncFast(route, ctx, res, allow)
        : this.#finishSync(route, ctx, res, allow);
    }

    const ctx = this.#newCtx(route, req, method, params, srv, ip);
    if (route.fast) {
      const invoke = route.invoke;
      let res: unknown;
      try {
        res = invoke(ctx);
      } catch (err) {
        return this.#beginFail(ctx, route.timeoutMs, allow, err);
      }
      if (res instanceof Response && ctx.fastClose()) return res;
      if (!isThenable(res) && !(res instanceof SseStream) && ctx.fastClose()) {
        try {
          return normalizeResult(
            res as never,
            route.preparedHeaders,
            route.status,
            route.defaultStatus,
            route.syncResponseSerializer,
          );
        } catch (err) {
          return this.#beginFail(ctx, route.timeoutMs, allow, err);
        }
      }
      return isThenable(res)
        ? this.#startAsyncFast(route, ctx, res, allow)
        : this.#finishSync(route, ctx, res, allow);
    }
    return this.#runChain(route.chain!, ctx, route.timeoutMs, allow);
  }

  #startAsyncFast(
    route: RouteRuntime,
    ctx: RequestContext,
    res: PromiseLike<unknown>,
    allow: boolean,
  ): Response | Promise<Response> {
    if (!this.#tracker.begin(ctx, allow)) {
      void Promise.resolve(res).catch(() => undefined);
      if (!ctx.deferred) this.#logDispose(ctx.dispose());
      return unavailable();
    }
    const p = res instanceof Promise ? res : Promise.resolve(res);
    return route.timeoutMs > 0
      ? this.#settleFastWithTimeout(p, route, ctx, route.timeoutMs)
      : this.#settleFast(p, route, ctx);
  }

  #allocSettleSlot(): AsyncSettleSlot {
    const existing = this.#freeSettle;
    if (existing !== undefined) {
      this.#freeSettle = existing.free;
      this.#freeSettleSize--;
      existing.free = undefined;
      return existing;
    }
    const slot: AsyncSettleSlot = {
      ctx: undefined,
      route: undefined,
      free: undefined,
      onFastOk: (val: unknown): Response | Promise<Response> => {
        const ctx = slot.ctx!;
        const route = slot.route!;
        this.#releaseSettleSlot(slot);
        if (val instanceof Response && ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return val;
        }
        try {
          const out =
            val instanceof SseStream ? this.#trackSse(val, ctx, route.preparedHeaders?.raw) : val;
          return this.#finalize(
            ctx,
            ctx.applyCookies(
              normalizeResult(
                out as never,
                route.preparedHeaders,
                route.status,
                route.defaultStatus,
                route.syncResponseSerializer,
              ),
            ),
          );
        } catch (err) {
          return this.#finishError(ctx, err);
        }
      },
      onChainOk: (r: Response): Response | Promise<Response> => {
        const ctx = slot.ctx!;
        this.#releaseSettleSlot(slot);
        if (!(r instanceof Response)) {
          return this.#finishError(
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          );
        }
        if (ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return r;
        }
        try {
          return this.#finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          return this.#finishError(ctx, err);
        }
      },
      onErr: (err: unknown): Promise<Response> => {
        const ctx = slot.ctx!;
        this.#releaseSettleSlot(slot);
        return this.#finishError(ctx, err);
      },
    };
    return slot;
  }

  #releaseSettleSlot(slot: AsyncSettleSlot): void {
    slot.ctx = undefined;
    slot.route = undefined;
    if (this.#freeSettleSize < MAX_FREE) {
      slot.free = this.#freeSettle;
      this.#freeSettle = slot;
      this.#freeSettleSize++;
    }
  }

  /**
   * Uses pooled `.then()` settlement callbacks so high-concurrency bursts avoid allocating
   * JSAsyncGenerator frames, `.then()` handler closures, or lexical environments per request.
   */
  #settleFast(res: Promise<unknown>, route: RouteRuntime, ctx: RequestContext): Promise<Response> {
    const slot = this.#allocSettleSlot();
    slot.ctx = ctx;
    slot.route = route;
    return res.then(slot.onFastOk, slot.onErr);
  }

  #finishSync(
    route: RouteRuntime,
    ctx: RequestContext,
    res: unknown,
    allow: boolean,
  ): Response | Promise<Response> {
    try {
      const out =
        res instanceof SseStream ? this.#trackSse(res, ctx, route.preparedHeaders?.raw) : res;
      const response = ctx.applyCookies(
        normalizeResult(
          out as never,
          route.preparedHeaders,
          route.status,
          route.defaultStatus,
          route.syncResponseSerializer,
        ),
      );
      if (ctx.deferred) return response;
      const disposal = ctx.dispose();
      if (!disposal) return response;
      return this.#awaitFinishSyncDispose(disposal, ctx, response, allow);
    } catch (err) {
      return this.#beginFail(ctx, route.timeoutMs, allow, err);
    }
  }

  #awaitFinishSyncDispose(
    disposal: Promise<void>,
    ctx: RequestContext,
    response: Response,
    allow: boolean,
  ): Promise<Response> {
    const tracked = this.#tracker.begin(ctx, allow);
    return disposal.then(
      () => {
        if (tracked) this.#tracker.finish(ctx);
        return response;
      },
      (c) => {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        if (tracked) this.#tracker.finish(ctx);
        return response;
      },
    );
  }

  #beginFail(
    ctx: RequestContext,
    timeoutMs: number,
    allow: boolean,
    err: unknown,
  ): Response | Promise<Response> {
    if (!this.#tracker.begin(ctx, allow)) {
      if (!ctx.deferred) this.#logDispose(ctx.dispose());
      return unavailable();
    }
    const work = this.#finishError(ctx, err);
    return timeoutMs > 0 ? this.#withTimeout(work, ctx, timeoutMs) : work;
  }

  #runChain(
    chain: MiddlewareHandler,
    ctx: RequestContext,
    timeout: number,
    allow: boolean,
  ): Response | Promise<Response> {
    if (!this.#tracker.begin(ctx, allow)) return unavailable();
    try {
      const res = chain(ctx);
      if (res instanceof Response) {
        if (ctx.fastClose()) {
          this.#tracker.finish(ctx);
          return res;
        }
        const done = this.#finalize(ctx, ctx.applyCookies(res));
        return timeout > 0 && done instanceof Promise
          ? this.#withTimeout(done, ctx, timeout)
          : done;
      }
      return timeout > 0
        ? this.#settleChainWithTimeout(res, ctx, timeout)
        : this.#settleChain(res, ctx);
    } catch (err) {
      const work = this.#finishError(ctx, err);
      return timeout > 0 ? this.#withTimeout(work, ctx, timeout) : work;
    }
  }

  #settleChain(res: Promise<Response>, ctx: RequestContext): Promise<Response> {
    const slot = this.#allocSettleSlot();
    slot.ctx = ctx;
    return res.then(slot.onChainOk, slot.onErr);
  }

  #finalize(ctx: RequestContext, response: Response): Response | Promise<Response> {
    const cleanup = this.#completeAsync(ctx);
    return cleanup !== undefined ? this.#awaitFinalize(cleanup, response) : response;
  }

  #awaitFinalize(cleanup: Promise<void>, response: Response): Promise<Response> {
    return cleanup.then(() => response);
  }

  async #finishError(ctx: RequestContext, err: unknown): Promise<Response> {
    try {
      return this.#safeCookies(ctx, await this.#mapError(err, ctx));
    } finally {
      const cleanup = this.#completeAsync(ctx);
      if (cleanup) await cleanup;
    }
  }

  #completeAsync(ctx: RequestContext): Promise<void> | undefined {
    if (!ctx.deferred) {
      let disposal: Promise<void> | undefined;
      try {
        disposal = ctx.dispose();
      } catch (c) {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
        return undefined;
      }
      if (disposal !== undefined) return this.#awaitScopeDispose(disposal, ctx);
    }
    this.#tracker.finish(ctx);
    return undefined;
  }

  #awaitScopeDispose(disposal: Promise<void>, ctx: RequestContext): Promise<void> {
    return disposal.then(
      () => this.#tracker.finish(ctx),
      (c) => {
        this.#logger.error("HTTP request scope dispose failed", c, {
          event: "http.scope.disposeFailed",
        });
        this.#tracker.finish(ctx);
      },
    );
  }

  readonly #onRequestTimeout = (slot: WheelSlot): void => {
    const ctx = slot.ctx as RequestContext | undefined;
    const resolve = slot.resolve;
    slot.resolve = undefined;
    if (!ctx || !resolve) return;
    const err = new HttpError(504, "Request timed out");
    ctx.abort(err);
    void this.#mapError(err, ctx).then((res) => {
      resolve(this.#safeCookies(ctx, res));
    });
  };

  #finishAfterTimeout(ctx: RequestContext): void {
    if (!ctx.deferred) this.#logDispose(ctx.dispose());
    this.#tracker.finish(ctx);
  }

  #bindTimedSlotHandlers(slot: WheelSlot): void {
    slot.onFastOk = (val: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      const route = slot.route as RouteRuntime | undefined;
      if (!ctx || !route) return;
      if (slot.state === 0) {
        if (val instanceof Response && ctx.fastClose()) {
          const resolve = slot.resolve!;
          this.#tracker.cancelRequestTimeout(slot);
          this.#tracker.finish(ctx);
          resolve(val);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          const out =
            val instanceof SseStream ? this.#trackSse(val, ctx, route.preparedHeaders?.raw) : val;
          finalized = this.#finalize(
            ctx,
            ctx.applyCookies(
              normalizeResult(
                out as never,
                route.preparedHeaders,
                route.status,
                route.defaultStatus,
                route.syncResponseSerializer,
              ),
            ),
          );
        } catch (err) {
          void this.#finishError(ctx, err).then(slot.onDoneOk!);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(slot.onDoneOk!, slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
    slot.onChainOk = (r: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        if (!(r instanceof Response)) {
          void this.#finishError(
            ctx,
            new HttpError(500, "HTTP middleware must return a Response.", { expose: false }),
          ).then(slot.onDoneOk!);
          return;
        }
        if (ctx.fastClose()) {
          const resolve = slot.resolve!;
          this.#tracker.cancelRequestTimeout(slot);
          this.#tracker.finish(ctx);
          resolve(r);
          return;
        }
        let finalized: Response | Promise<Response>;
        try {
          finalized = this.#finalize(ctx, ctx.applyCookies(r));
        } catch (err) {
          void this.#finishError(ctx, err).then(slot.onDoneOk!);
          return;
        }
        if (finalized instanceof Promise) {
          void finalized.then(slot.onDoneOk!, slot.onErr!);
          return;
        }
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(finalized);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
    slot.onDoneOk = (res: Response): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (slot.state === 0) {
        const resolve = slot.resolve!;
        this.#tracker.cancelRequestTimeout(slot);
        resolve(res);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        if (ctx) this.#finishAfterTimeout(ctx);
      }
    };
    slot.onErr = (err: unknown): void => {
      const ctx = slot.ctx as RequestContext | undefined;
      if (!ctx) return;
      if (slot.state === 0) {
        void this.#finishError(ctx, err).then(slot.onDoneOk!);
        return;
      }
      if (slot.state === 2) {
        slot.ctx = undefined;
        slot.route = undefined;
        this.#tracker.releaseTimedOutSlot(slot);
        this.#finishAfterTimeout(ctx);
      }
    };
  }

  #settleFastWithTimeout(
    res: Promise<unknown>,
    route: RouteRuntime,
    ctx: RequestContext,
    timeoutMs: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    slot.route = route;
    if (slot.onFastOk === undefined) this.#bindTimedSlotHandlers(slot);
    void res.then(slot.onFastOk!, slot.onErr!);
    return promise;
  }

  #settleChainWithTimeout(
    res: Promise<Response>,
    ctx: RequestContext,
    timeoutMs: number,
  ): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    if (slot.onChainOk === undefined) this.#bindTimedSlotHandlers(slot);
    void res.then(slot.onChainOk!, slot.onErr!);
    return promise;
  }

  #withTimeout(work: Promise<Response>, ctx: RequestContext, timeoutMs: number): Promise<Response> {
    const promise = new Promise<Response>(captureTimedResolve);
    const resolve = pendingTimedResolve!;
    pendingTimedResolve = undefined;
    const slot = this.#tracker.acquireRequestTimeout(
      timeoutMs,
      this.#onRequestTimeout,
      ctx,
      resolve,
    );
    if (slot.onDoneOk === undefined) this.#bindTimedSlotHandlers(slot);
    void work.then(slot.onDoneOk!, slot.onErr!);
    return promise;
  }

  #safeCookies(ctx: RequestContext, res: Response): Response {
    try {
      return ctx.applyCookies(res);
    } catch (cause) {
      this.#logger.error("Failed to apply cookies to error response", cause, {
        event: "http.cookies.applyFailed",
        method: ctx.method,
        path: ctx.path,
      });
      return res;
    }
  }

  async #mapError(error: unknown, ctx: HttpContext): Promise<Response> {
    try {
      const filter = (this.#errorFilter ??= new ErrorFilter(this.#logger));
      const res = await filter.handleError(error, ctx);
      if (res instanceof Response) return res;
      this.#logger.error("HTTP error filter did not return a Response", undefined, {
        event: "http.errorFilter.invalidResponse",
        method: ctx.method,
        path: ctx.path,
      });
      return fallback500();
    } catch (err) {
      this.#logger.error("HTTP error filter failed", err, {
        event: "http.errorFilter.failed",
        method: ctx.method,
        path: ctx.path,
      });
      return fallback500();
    }
  }

  async #upgrade(
    gw: GatewayRuntime,
    gwId: number,
    req: BunRequest,
    srv: Server<GatewaySocketData>,
  ): Promise<Response | undefined> {
    if (this.#state !== "listening" || this.#tracker.draining) return unavailable();
    let customData: Readonly<Record<string, unknown>> | undefined;
    try {
      const upgradeFn = gw.upgrade;
      if (upgradeFn) {
        let query: URLSearchParams | undefined,
          cookies: CookieJar | undefined,
          ipDone = false,
          ipVal: string | undefined;
        const trusted = this.#trustedProxies;
        const uctx: UpgradeContext = {
          request: req,
          gateway: gw.name,
          path: gw.path,
          headers: req.headers,
          get query() {
            return (query ??= parseQuery(req.url));
          },
          get cookies() {
            return (cookies ??= new CookieJar(req));
          },
          get ip() {
            if (!ipDone) {
              ipDone = true;
              ipVal = resolveClientIp(req, srv.requestIP(req)?.address, trusted);
            }
            return ipVal;
          },
        };
        const res = await upgradeFn(uctx);
        if (res instanceof Response) return res;
        if (res === false) return new Response("Forbidden", { status: 403 });
        if (res && typeof res === "object" && "allow" in res) {
          const dec = res as UpgradeDecision;
          if (!dec.allow) return new Response("Forbidden", { status: 403 });
          if (dec.data && typeof dec.data === "object") customData = Object.freeze({ ...dec.data });
        }
      }
    } catch (cause) {
      this.#logger.error("WebSocket upgrade rejected by handler", cause, {
        event: "http.ws.upgradeRejected",
        gateway: gw.name,
        path: gw.path,
      });
      return new Response("Upgrade failed", { status: 500 });
    }
    if (this.#state !== "listening" || this.#tracker.draining) return unavailable();
    return srv.upgrade(req, {
      data: { gatewayId: gwId, data: customData },
    })
      ? undefined
      : new Response("WebSocket upgrade failed", { status: 400 });
  }

  #websocketHandler() {
    const sockets = (this.#socketContexts ??= new Map<
      ServerWebSocket<GatewaySocketData>,
      SocketContext & { dispose(): Promise<void> }
    >());
    const cleanups = (this.#pendingSocketCleanups ??= new Set<Promise<void>>());
    const bytes = (d: Buffer) => (d instanceof Uint8Array ? d : new Uint8Array(d));
    return {
      open: (ws: ServerWebSocket<GatewaySocketData>) => {
        const rt =
          ws.data.gatewayId !== undefined
            ? this.#gatewayRuntimes[ws.data.gatewayId]
            : ws.data.gateway;
        if (!rt) return;
        const ctx = createSocketRuntime(ws, rt);
        sockets.set(ws, ctx);
        void this.#invokeSocket("open", ctx, ws);
      },
      message: (ws: ServerWebSocket<GatewaySocketData>, m: string | Buffer) => {
        const ctx = sockets.get(ws);
        if (ctx) void this.#invokeSocket("message", ctx, ws, typeof m === "string" ? m : bytes(m));
      },
      close: (ws: ServerWebSocket<GatewaySocketData>, code: number, reason: string) => {
        const ctx = sockets.get(ws);
        sockets.delete(ws);
        if (!ctx) return;
        const pending = this.#invokeSocket("close", ctx, ws, code, reason);
        const drop = () =>
          ctx.dispose().catch((c) =>
            this.#logger.error("WebSocket scope dispose failed", c, {
              event: "http.ws.scopeDisposeFailed",
            }),
          );
        const cleanup = pending ? pending.finally(drop) : drop();
        cleanups.add(cleanup);
        void cleanup.finally(() => cleanups.delete(cleanup));
      },
      ping: (ws: ServerWebSocket<GatewaySocketData>, d: Buffer) => {
        const c = sockets.get(ws);
        if (c) void this.#invokeSocket("ping", c, ws, bytes(d));
      },
      pong: (ws: ServerWebSocket<GatewaySocketData>, d: Buffer) => {
        const c = sockets.get(ws);
        if (c) void this.#invokeSocket("pong", c, ws, bytes(d));
      },
    };
  }

  #invokeSocket(
    kind: SocketEvent,
    ctx: SocketContext,
    ws: ServerWebSocket<GatewaySocketData>,
    ...args: unknown[]
  ): Promise<void> | undefined {
    const rt =
      ws.data.gatewayId !== undefined ? this.#gatewayRuntimes[ws.data.gatewayId] : ws.data.gateway;
    if (!rt) return undefined;
    const h = rt[kind];
    if (!h) return undefined;
    const logErr = (c: unknown) =>
      this.#logger.error(`WebSocket ${kind} handler failed`, c, {
        event: "http.ws.handlerFailed",
        gateway: rt.name,
        kind,
      });
    try {
      const fn = h as (...a: unknown[]) => unknown;
      const res = fn(ctx, ...args);
      if (isThenable(res)) return Promise.resolve(res).then(() => undefined, logErr);
    } catch (c) {
      logErr(c);
    }
    return undefined;
  }

  async #drainInternal(): Promise<void> {
    const timeoutMs = this.#shutdownTimeout;
    const deadline = Date.now() + timeoutMs;
    if (this.#drainDelay > 0)
      await new Promise((r) => setTimeout(r, Math.min(this.#drainDelay, timeoutMs)));
    const server = this.#server;
    if (!server) {
      this.#state = "stopped";
      return;
    }
    let timedOut = false;
    const stopping = server.stop(false);
    if (this.#tracker.size > 0 && !(await this.#waitUntil(this.#tracker.waitForIdle(), deadline)))
      timedOut = true;
    if (this.#streams?.size) {
      for (const [s, c] of [...this.#streams]) {
        c.abort(new Error("HTTP server shutting down"));
        s.close();
      }
    }
    this.#closeSockets("server shutting down");
    if (!(await this.#waitUntil(stopping, deadline))) timedOut = true;
    const cleanups = this.#pendingSocketCleanups;
    if (!timedOut && cleanups !== undefined && cleanups.size > 0) {
      const waitC = (async () => {
        while (cleanups.size > 0) await Promise.allSettled([...cleanups]);
      })();
      if (!(await this.#waitUntil(waitC, deadline))) timedOut = true;
    }
    if (timedOut) {
      const err = new HttpShutdownTimeoutError("graceful shutdown", timeoutMs);
      this.#tracker.abortAll(err);
      await this.#forceStop(server);
      await this.#teardown(err, "server shutting down", false);
      throw err;
    }
    this.#server = this.#url = this.#port = undefined;
    this.#state = "stopped";
  }

  async #forceStop(server: Server<GatewaySocketData>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        server.stop(true),
        new Promise<void>((r) => {
          timer = setTimeout(r, 100);
          timer.unref?.();
        }),
      ]);
    } catch (c) {
      this.#logger.error("HTTP server force stop failed", c, {
        event: "http.server.forceStopFailed",
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #waitUntil(p: Promise<unknown>, deadline: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race<boolean>([
      p.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now()));
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }
}
