// @sunxjs/transform-ignore
import { isRecord } from "@sunxjs/core/internal";
import { HttpDefinitionError } from "../errors/index.ts";
import type { HttpContext } from "../types.ts";
import type { SessionData, SessionRecord } from "./store.ts";

const FLASH_BUCKET_KEY = "__sunx_flash__";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface SessionCommitState {
  persisted: boolean;
  dataChanged: boolean;
  touched: boolean;
  regenerated: boolean;
  cleared: boolean;
  setKeys: Set<string> | undefined;
  deletedKeys: Set<string> | undefined;
  flashSetKeys: Set<string> | undefined;
  flashDeletedKeys: Set<string> | undefined;
  obsoleteIds: string[];
  data: Record<string, unknown>;
  flash: Record<string, unknown> | undefined;
}

const commitMeta = new WeakMap<HttpSession<SessionData>, SessionCommitState>();

export function getSessionCommitState(
  session: HttpSession<SessionData>,
): SessionCommitState | undefined {
  return commitMeta.get(session);
}

export function snapshotSessionRecord(
  state: SessionCommitState,
  expiresAt: number,
  latestStored?: SessionRecord<object>,
): SessionRecord {
  const payload = Object.create(null) as Record<string, unknown>;
  let flashCopy: Record<string, unknown> | undefined;

  if (latestStored !== undefined && !state.cleared && !state.regenerated && state.persisted) {
    // Merge only keys mutated by this request onto the latest persisted record so
    // concurrent same-session requests writing disjoint keys never lose updates.
    const latest = sanitizeObject(latestStored.data);
    const latestRawFlash = latest[FLASH_BUCKET_KEY];
    if (FLASH_BUCKET_KEY in latest) delete latest[FLASH_BUCKET_KEY];
    for (const key of Object.keys(latest)) payload[key] = latest[key];
    if (state.deletedKeys) {
      for (const key of state.deletedKeys) delete payload[key];
    }
    if (state.setKeys) {
      for (const key of state.setKeys) {
        if (Object.hasOwn(state.data, key)) payload[key] = state.data[key];
      }
    }
    if (isRecord(latestRawFlash)) {
      const sanitizedLatestFlash = sanitizeObject(latestRawFlash);
      if (Object.keys(sanitizedLatestFlash).length > 0) flashCopy = sanitizedLatestFlash;
    }
    if (flashCopy && state.flashDeletedKeys) {
      for (const key of state.flashDeletedKeys) delete flashCopy[key];
    }
    if (state.flash && state.flashSetKeys) {
      flashCopy ??= Object.create(null) as Record<string, unknown>;
      for (const key of state.flashSetKeys) {
        if (Object.hasOwn(state.flash, key)) flashCopy[key] = state.flash[key];
      }
    }
  } else {
    for (const key of Object.keys(state.data)) payload[key] = state.data[key];
    if (state.flash && Object.keys(state.flash).length > 0) {
      flashCopy = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(state.flash)) flashCopy[key] = state.flash[key];
    }
  }

  if (flashCopy && Object.keys(flashCopy).length > 0) {
    payload[FLASH_BUCKET_KEY] = flashCopy;
  }
  return { data: payload, expiresAt };
}

function sanitizeObject(source: unknown): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (!isRecord(source)) return out;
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
 * Per-request HTTP session handle built into `HttpContext` (`ctx.session` / `input.session`).
 * Exposes typed data access, flash messages, session ID rotation (`regenerate`), and destruction (`destroy`).
 * Changes are persisted and `Set-Cookie` headers are flushed automatically before sending the response.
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
    if (isRecord(rawFlash)) {
      const flashObj = sanitizeObject(rawFlash);
      if (Object.keys(flashObj).length > 0) flash = flashObj;
    }
    this.#state = {
      persisted: !isNew,
      dataChanged: false,
      touched: false,
      regenerated: false,
      cleared: false,
      setKeys: undefined,
      deletedKeys: undefined,
      flashSetKeys: undefined,
      flashDeletedKeys: undefined,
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

  get<K extends keyof T & string>(key: K): T[K] | undefined;
  get<V = unknown>(key: string): V | undefined;
  get(key: string): unknown {
    return Object.hasOwn(this.#state.data, key) ? this.#state.data[key] : undefined;
  }

  has(key: keyof T & string): boolean {
    return Object.hasOwn(this.#state.data, key);
  }

  set<K extends keyof T & string>(key: K, value: T[K]): this {
    this.#assertActive();
    assertSafeKey(key);
    this.#state.data[key] = value;
    (this.#state.setKeys ??= new Set()).add(key);
    this.#state.deletedKeys?.delete(key);
    this.#dirty = true;
    this.#state.dataChanged = true;
    return this;
  }

  delete(key: keyof T & string): boolean {
    this.#assertActive();
    if (!Object.hasOwn(this.#state.data, key)) return false;
    delete this.#state.data[key];
    (this.#state.deletedKeys ??= new Set()).add(key);
    this.#state.setKeys?.delete(key);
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
    this.#state.cleared = true;
    this.#state.setKeys?.clear();
    this.#state.deletedKeys?.clear();
    this.#state.flashSetKeys?.clear();
    this.#state.flashDeletedKeys?.clear();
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
    (this.#state.flashSetKeys ??= new Set()).add(key);
    this.#state.flashDeletedKeys?.delete(key);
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
    (this.#state.flashDeletedKeys ??= new Set()).add(key);
    this.#state.flashSetKeys?.delete(key);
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
 * Typed helper returning `ctx.session` narrowed to `HttpSession<T>`.
 */
export function getSession<T extends object = SessionData>(
  ctx: Pick<HttpContext, "session">,
): HttpSession<T> {
  return ctx.session as unknown as HttpSession<T>;
}
