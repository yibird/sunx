// @sunxjs/transform-ignore
import { createStateKey } from "../context.ts";
import type { CookieOptions, CookieSecret } from "../cookies.ts";
import { HttpDefinitionError } from "../errors.ts";
import { assertOptionKeys } from "../module.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import { checkPosFinite, checkPosInt, isThenable } from "./shared.ts";

/** Plain key-value payload stored inside an HTTP session. */
export type SessionData = Record<string, unknown>;

/** Persisted session record stored by a `SessionStore`. */
export interface SessionRecord<T extends object = SessionData> {
  readonly data: T;
  /** Absolute expiration timestamp in epoch milliseconds. */
  readonly expiresAt: number;
}

/**
 * Pluggable persistence backend for `session()` middleware.
 * Implementations may be synchronous (e.g. `MemorySessionStore`) or async (e.g. Redis / `@sunxjs/cache`).
 */
export interface SessionStore<T extends object = SessionData> {
  get(id: string): SessionRecord<T> | undefined | Promise<SessionRecord<T> | undefined>;
  set(id: string, record: SessionRecord<T>, ttlMs: number): void | Promise<void>;
  delete(id: string): void | Promise<void>;
  /** Optional fast path used when only expiration slides forward without payload changes. */
  touch?(id: string, expiresAt: number, ttlMs: number): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

/** Configuration options for the built-in `session()` middleware. */
export interface SessionOptions<T extends object = SessionData> {
  /**
   * HMAC-SHA256 signing secret (or rotation array `[V2, V1]`) for the session ID cookie.
   * When set, incoming tampered cookies are rejected before touching `store.get()`.
   */
  readonly secret?: CookieSecret;
  /** Session cookie name. Defaults to `"sid"`. */
  readonly name?: string;
  /** Session time-to-live in milliseconds. Defaults to `86_400_000` (24 hours). */
  readonly ttlMs?: number;
  /** Backing session store. Defaults to a bounded `MemorySessionStore`. */
  readonly store?: SessionStore<T>;
  /** Maximum entries retained by the default `MemorySessionStore`. Defaults to `10_000`. */
  readonly maxEntries?: number;
  /**
   * Cookie attributes merged onto `{ path: "/", httpOnly: true, sameSite: "lax" }`.
   * When neither `maxAge` nor `expires` is present in `cookie`, `maxAge` defaults to
   * `Math.floor(ttlMs / 1000)`. Pass `cookie: { maxAge: undefined }` for a browser-session cookie.
   */
  readonly cookie?: CookieOptions;
  /** Slide session TTL and re-emit `Set-Cookie` on every active request. Defaults to `false`. */
  readonly rolling?: boolean;
  /** Persist and emit cookies for untouched new sessions. Defaults to `false`. */
  readonly saveUninitialized?: boolean;
  /** Custom cryptographically strong session ID generator. Defaults to 256-bit base64url. */
  readonly genId?: (ctx: HttpContext) => string;
  /** Predicate to bypass session loading and committing for specific requests (e.g. health probes). */
  readonly skip?: (ctx: HttpContext) => boolean | Promise<boolean>;
}

const DEFAULT_COOKIE_NAME = "sid";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const FLASH_BUCKET_KEY = "__sunx_flash__";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SESSION_STATE_KEY = createStateKey<HttpSession>("sunx.http.session");

interface SessionCommitState {
  persisted: boolean;
  dataChanged: boolean;
  touched: boolean;
  regenerated: boolean;
  obsoleteIds: string[];
  data: Record<string, unknown>;
  flash: Record<string, unknown> | undefined;
}

const commitMeta = new WeakMap<HttpSession<SessionData>, SessionCommitState>();

function snapshotRecord(state: SessionCommitState, expiresAt: number): SessionRecord {
  const payload = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(state.data)) payload[key] = state.data[key];
  if (state.flash && Object.keys(state.flash).length > 0) {
    const flashCopy = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(state.flash)) flashCopy[key] = state.flash[key];
    payload[FLASH_BUCKET_KEY] = flashCopy;
  }
  return { data: payload, expiresAt };
}

const defaultGenId = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

/** Mirrors `CookieJar` browser security checks so invalid configs fail fast at middleware creation. */
function assertCookieConfig(name: string, o: CookieOptions): void {
  const bad =
    (name.startsWith("__Secure-") && o.secure !== true) ||
    (name.startsWith("__Host-") &&
      (o.secure !== true || (o.path !== undefined && o.path !== "/") || o.domain !== undefined)) ||
    (o.sameSite === "none" && o.secure !== true);
  if (bad) {
    throw new HttpDefinitionError(
      `Session cookie "${name}" would be rejected by browsers: secure/sameSite/path/domain attributes are invalid.`,
    );
  }
}

function validateSecrets(secret: CookieSecret): void {
  const list = typeof secret === "string" ? [secret] : secret;
  if (!Array.isArray(list) || list.length === 0) {
    throw new HttpDefinitionError(
      "Session signing secret must be a non-empty string or non-empty string array.",
    );
  }
  for (const key of list) {
    if (typeof key !== "string" || key.length === 0) {
      throw new HttpDefinitionError("Session signing secret must not contain empty keys.");
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copies own enumerable keys into a null-prototype object, stripping prototype-pollution keys. */
function sanitizeObject(source: unknown): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (!isPlainRecord(source)) return out;
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = source[key];
  }
  return out;
}

function assertSafeKey(key: string): void {
  if (FORBIDDEN_KEYS.has(key) || key === FLASH_BUCKET_KEY) {
    throw new HttpDefinitionError(`Session key "${key}" is reserved and cannot be written.`);
  }
}

/**
 * Bounded LRU-ish in-memory `SessionStore` with `structuredClone` isolation and lazy `unref()`'d
 * expiration sweeps. Suitable for single-instance servers, development, and tests.
 */
export class MemorySessionStore<T extends object = SessionData> implements SessionStore<T> {
  readonly #records = new Map<string, SessionRecord<T>>();
  readonly #max: number;
  readonly #interval: number;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES, sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS) {
    checkPosInt(maxEntries, "MemorySessionStore maxEntries must be a positive integer.");
    checkPosFinite(
      sweepIntervalMs,
      "MemorySessionStore sweepIntervalMs must be a positive finite number.",
    );
    this.#max = maxEntries;
    this.#interval = Math.min(Math.max(sweepIntervalMs, 1_000), DEFAULT_SWEEP_INTERVAL_MS);
  }

  get size(): number {
    return this.#records.size;
  }

  get(id: string): SessionRecord<T> | undefined {
    const rec = this.#records.get(id);
    if (!rec) return undefined;
    if (rec.expiresAt <= Date.now()) {
      this.#records.delete(id);
      this.#maybeStopTimer();
      return undefined;
    }
    // Promote recently read sessions to the tail of the Map insertion order.
    this.#records.delete(id);
    this.#records.set(id, rec);
    return { data: structuredClone(rec.data), expiresAt: rec.expiresAt };
  }

  set(id: string, record: SessionRecord<T>, _ttlMs: number): void {
    const now = Date.now();
    if (record.expiresAt <= now) {
      this.#records.delete(id);
      this.#maybeStopTimer();
      return;
    }
    if (!this.#records.has(id) && this.#records.size >= this.#max) {
      // Reclaim expired entries first (bounded scan) before evicting the oldest active session.
      let checked = 0;
      for (const [k, r] of this.#records) {
        if (r.expiresAt <= now) this.#records.delete(k);
        if (++checked >= 16) break;
      }
      if (this.#records.size >= this.#max) {
        const oldest = this.#records.keys().next().value;
        if (oldest !== undefined) this.#records.delete(oldest);
      }
    }
    this.#records.delete(id);
    this.#records.set(id, { data: structuredClone(record.data), expiresAt: record.expiresAt });
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        const t = Date.now();
        for (const [k, r] of this.#records) {
          if (r.expiresAt <= t) this.#records.delete(k);
        }
        this.#maybeStopTimer();
      }, this.#interval);
      this.#timer.unref?.();
    }
  }

  delete(id: string): void {
    this.#records.delete(id);
    this.#maybeStopTimer();
  }

  touch(id: string, expiresAt: number, _ttlMs: number): void {
    const rec = this.#records.get(id);
    if (!rec) return;
    if (rec.expiresAt <= Date.now() || expiresAt <= Date.now()) {
      this.#records.delete(id);
      this.#maybeStopTimer();
      return;
    }
    this.#records.delete(id);
    this.#records.set(id, { data: rec.data, expiresAt });
  }

  dispose(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#records.clear();
  }

  #maybeStopTimer(): void {
    if (this.#records.size === 0 && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}

/**
 * Per-request HTTP session handle exposing typed data access, flash messages, session ID rotation
 * (`regenerate`), and destruction (`destroy`). Changes are persisted automatically when the
 * `session()` middleware completes (including on error responses).
 */
export class HttpSession<T extends object = SessionData> {
  readonly #genId: () => string;
  readonly #state: SessionCommitState;
  #id: string;
  #isNew: boolean;
  #dirty = false;
  #destroyed = false;

  constructor(id: string, genId: () => string, initialData?: T, isNew = true) {
    this.#id = id;
    this.#genId = genId;
    this.#isNew = isNew;
    const sanitized = sanitizeObject(initialData);
    const rawFlash = sanitized[FLASH_BUCKET_KEY];
    if (FLASH_BUCKET_KEY in sanitized) {
      delete sanitized[FLASH_BUCKET_KEY];
    }
    let flash: Record<string, unknown> | undefined;
    if (isPlainRecord(rawFlash)) {
      const flashObj = sanitizeObject(rawFlash);
      if (Object.keys(flashObj).length > 0) flash = flashObj;
    }
    this.#state = {
      persisted: !isNew,
      dataChanged: false,
      touched: false,
      regenerated: false,
      obsoleteIds: [],
      data: sanitized,
      flash,
    };
    commitMeta.set(this as unknown as HttpSession<SessionData>, this.#state);
  }

  get id(): string {
    return this.#id;
  }

  get isNew(): boolean {
    return this.#isNew;
  }

  get isDirty(): boolean {
    return this.#dirty;
  }

  get isDestroyed(): boolean {
    return this.#destroyed;
  }

  /** Returns a frozen shallow snapshot of the session data (null-prototype, safe to read). */
  get data(): Readonly<T> {
    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(this.#state.data)) copy[key] = this.#state.data[key];
    return Object.freeze(copy) as Readonly<T>;
  }

  get<K extends keyof T & string>(key: K): T[K] | undefined {
    return Object.hasOwn(this.#state.data, key) ? (this.#state.data[key] as T[K]) : undefined;
  }

  has(key: keyof T & string): boolean {
    return Object.hasOwn(this.#state.data, key);
  }

  set<K extends keyof T & string>(key: K, value: T[K]): this {
    this.#assertActive();
    assertSafeKey(key);
    this.#state.data[key] = value;
    this.#dirty = true;
    this.#state.dataChanged = true;
    return this;
  }

  delete(key: keyof T & string): boolean {
    this.#assertActive();
    if (!Object.hasOwn(this.#state.data, key)) return false;
    delete this.#state.data[key];
    this.#dirty = true;
    this.#state.dataChanged = true;
    return true;
  }

  clear(): this {
    this.#assertActive();
    const hadData = Object.keys(this.#state.data).length > 0;
    const hadFlash = this.#state.flash !== undefined && Object.keys(this.#state.flash).length > 0;
    this.#state.data = Object.create(null) as Record<string, unknown>;
    this.#state.flash = undefined;
    if (hadData || hadFlash) {
      this.#dirty = true;
      this.#state.dataChanged = true;
    }
    return this;
  }

  /** Extends the session TTL at commit time without rewriting unchanged payload data. */
  touch(): this {
    this.#assertActive();
    this.#state.touched = true;
    this.#dirty = true;
    return this;
  }

  /**
   * Issues a fresh session ID and schedules deletion of the previous persisted ID(s) to mitigate
   * session-fixation attacks (call on login or privilege elevation).
   * Pass `nextData` to replace the current session data atomically.
   */
  regenerate(nextData?: Partial<T>): this {
    this.#assertActive();
    if (this.#state.persisted || this.#state.obsoleteIds.length > 0) {
      this.#state.obsoleteIds.push(this.#id);
    }
    this.#id = this.#genId();
    if (nextData !== undefined) {
      const sanitized = sanitizeObject(nextData);
      delete sanitized[FLASH_BUCKET_KEY];
      this.#state.data = sanitized;
    }
    this.#isNew = true;
    this.#state.persisted = false;
    this.#state.regenerated = true;
    this.#dirty = true;
    this.#state.dataChanged = true;
    return this;
  }

  /** Marks the session for deletion from the backing store and expires the client cookie. */
  destroy(): void {
    if (this.#destroyed) return;
    if (this.#state.persisted) this.#state.obsoleteIds.push(this.#id);
    this.#state.data = Object.create(null) as Record<string, unknown>;
    this.#state.flash = undefined;
    this.#destroyed = true;
    this.#dirty = false;
    this.#state.dataChanged = false;
    this.#state.touched = false;
    this.#state.regenerated = false;
  }

  /** Stores a one-time flash value (survives a redirect and is cleared on `consumeFlash`). */
  flash(key: string, value: unknown): this {
    this.#assertActive();
    assertSafeKey(key);
    (this.#state.flash ??= Object.create(null) as Record<string, unknown>)[key] = value;
    this.#dirty = true;
    this.#state.dataChanged = true;
    return this;
  }

  /** Reads a flash value without removing it from the session. */
  peekFlash<V = unknown>(key: string): V | undefined {
    return this.#state.flash && Object.hasOwn(this.#state.flash, key)
      ? (this.#state.flash[key] as V)
      : undefined;
  }

  /** Reads and immediately removes a flash value, marking the session dirty if present. */
  consumeFlash<V = unknown>(key: string): V | undefined {
    this.#assertActive();
    if (!this.#state.flash || !Object.hasOwn(this.#state.flash, key)) return undefined;
    const value = this.#state.flash[key] as V;
    delete this.#state.flash[key];
    this.#dirty = true;
    this.#state.dataChanged = true;
    return value;
  }

  #assertActive(): void {
    if (this.#destroyed) {
      throw new HttpDefinitionError("Cannot mutate a destroyed session.");
    }
  }
}

/**
 * Retrieves the active `HttpSession` attached by `session()` middleware from `ctx` or handler `input`.
 * Throws `HttpDefinitionError` when `session()` middleware is not registered on the route.
 */
export function getSession<T extends object = SessionData>(
  ctx: Pick<HttpContext, "get">,
): HttpSession<T> {
  const sess = ctx.get(SESSION_STATE_KEY);
  if (!sess) {
    throw new HttpDefinitionError(
      "Session is not available on this request. Register session() middleware first.",
    );
  }
  return sess as HttpSession<T>;
}

/**
 * Server-side HTTP session middleware backed by a pluggable `SessionStore`.
 * Supports optional HMAC-SHA256 signed cookies (with zero-downtime key rotation), `rolling` TTL,
 * `saveUninitialized`, flash messages, `regenerate()` fixation protection, and error-path commit.
 */
export function session<T extends object = SessionData>(
  options: SessionOptions<T> = {},
): HttpMiddleware {
  assertOptionKeys("session", options, [
    "secret",
    "name",
    "ttlMs",
    "store",
    "maxEntries",
    "cookie",
    "rolling",
    "saveUninitialized",
    "genId",
    "skip",
  ]);
  const name = options.name ?? DEFAULT_COOKIE_NAME;
  if (typeof name !== "string" || !name.trim()) {
    throw new HttpDefinitionError("session name must be a non-empty string.");
  }
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  checkPosFinite(ttlMs, "session ttlMs must be a positive finite number.");
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  checkPosInt(maxEntries, "session maxEntries must be a positive integer.");
  if (options.secret !== undefined) validateSecrets(options.secret);
  if (options.genId !== undefined && typeof options.genId !== "function") {
    throw new HttpDefinitionError("session genId must be a function.");
  }
  if (options.skip !== undefined && typeof options.skip !== "function") {
    throw new HttpDefinitionError("session skip must be a function.");
  }

  const userCookie = options.cookie ?? {};
  const cookieOpts: CookieOptions = {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    ...userCookie,
  };
  if (!("maxAge" in userCookie) && !("expires" in userCookie)) {
    cookieOpts.maxAge = Math.floor(ttlMs / 1_000);
  }
  assertCookieConfig(name, cookieOpts);

  const secret = options.secret;
  const rolling = options.rolling === true;
  const saveUninitialized = options.saveUninitialized === true;
  const genId = options.genId;
  const skip = options.skip;
  const store: SessionStore<T> = options.store ?? new MemorySessionStore<T>(maxEntries);

  const writeCookie = (ctx: HttpContext, id: string): void => {
    if (secret !== undefined) {
      ctx.cookies.setSigned(name, id, secret, cookieOpts);
    } else {
      ctx.cookies.set(name, id, cookieOpts);
    }
  };

  const commitSession = async (ctx: HttpContext, sess: HttpSession<T>): Promise<void> => {
    const meta = commitMeta.get(sess as unknown as HttpSession<SessionData>);
    if (!meta) return;

    const obsolete = meta.obsoleteIds;
    if (sess.isDestroyed) {
      for (const oldId of obsolete) {
        await store.delete(oldId);
      }
      ctx.cookies.delete(name, cookieOpts);
      return;
    }

    const shouldSave = meta.dataChanged || (sess.isNew && saveUninitialized) || meta.regenerated;
    if (shouldSave) {
      for (const oldId of obsolete) {
        if (oldId !== sess.id) await store.delete(oldId);
      }
      await store.set(sess.id, snapshotRecord(meta, Date.now() + ttlMs) as SessionRecord<T>, ttlMs);
      writeCookie(ctx, sess.id);
      return;
    }

    const shouldTouch = !sess.isNew && (meta.touched || rolling);
    if (shouldTouch) {
      const expiresAt = Date.now() + ttlMs;
      if (store.touch) {
        await store.touch(sess.id, expiresAt, ttlMs);
      } else {
        await store.set(sess.id, snapshotRecord(meta, expiresAt) as SessionRecord<T>, ttlMs);
      }
      writeCookie(ctx, sess.id);
    }
  };

  const runWithSession = async (ctx: HttpContext, next: HttpNext): Promise<Response> => {
    const makeId = (): string => {
      const id = genId ? genId(ctx) : defaultGenId();
      if (typeof id !== "string" || id.length === 0) {
        throw new HttpDefinitionError("session genId must return a non-empty string.");
      }
      return id;
    };

    const incomingId =
      secret !== undefined ? ctx.cookies.getSigned(name, secret) : ctx.cookies.get(name);
    let record: SessionRecord<T> | undefined;
    if (incomingId) {
      const loaded = store.get(incomingId);
      record = isThenable(loaded) ? await loaded : loaded;
    }

    const sess =
      incomingId && record !== undefined && record.expiresAt > Date.now()
        ? new HttpSession<T>(incomingId, makeId, record.data, false)
        : new HttpSession<T>(makeId(), makeId, undefined, true);

    ctx.set(SESSION_STATE_KEY, sess as unknown as HttpSession);
    try {
      return await next();
    } finally {
      await commitSession(ctx, sess);
    }
  };

  const awaitSkip = async (
    pending: PromiseLike<boolean>,
    ctx: HttpContext,
    next: HttpNext,
  ): Promise<Response> => ((await pending) ? next() : runWithSession(ctx, next));

  return {
    handle(ctx, next) {
      if (skip) {
        const s = skip(ctx);
        if (isThenable(s)) return awaitSkip(s, ctx, next);
        if (s) return next();
      }
      return runWithSession(ctx, next);
    },
  };
}
