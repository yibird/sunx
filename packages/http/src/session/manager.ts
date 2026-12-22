// @sunxjs/transform-ignore
import type { CookieOptions, CookieSecret } from "../cookies.ts";
import { HttpDefinitionError } from "../errors.ts";
import type { HttpContext, HttpMiddleware, HttpNext } from "../types.ts";
import { getSessionCommitState, HttpSession, snapshotSessionRecord } from "./http-session.ts";
import {
  checkPosFinite,
  checkPosInt,
  DEFAULT_COOKIE_NAME,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  MemorySessionStore,
  type SessionData,
  type SessionOptions,
  type SessionRecord,
  type SessionStore,
} from "./store.ts";

const ALLOWED_KEYS = [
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
] as const;

function assertSessionOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("HttpModule.session options must be a boolean or object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`HttpModule.session: unknown option "${key}".`);
    }
  }
}

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

const defaultGenId = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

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

/** @internal Hook surface implemented by `RequestContext` for eager/async session attachment. */
export interface SessionCarrier extends HttpContext {
  _attachSession?(session: HttpSession, managedAsync: boolean): void;
}

/**
 * @internal Built-in core HTTP session engine owned by `HttpServer`.
 * - Default lazy mode (`eager === false`): zero allocation & zero pipeline wrapping on routes that
 *   never read `ctx.session`; resolves and commits synchronously via `MemorySessionStore`.
 * - Eager/async mode (`eager === true`): activated when a custom `store` (e.g. Redis), `rolling`,
 *   `saveUninitialized`, or `skip` is configured; preloads before handlers and commits in `finally`.
 */
export class SessionManager {
  readonly enabled: boolean;
  readonly eager: boolean;
  readonly lifecycleHook: HttpMiddleware | undefined;
  readonly #name: string;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #secret: CookieSecret | undefined;
  readonly #cookieOpts: CookieOptions;
  readonly #rolling: boolean;
  readonly #saveUninitialized: boolean;
  readonly #genId: ((ctx: HttpContext) => string) | undefined;
  readonly #skip: ((ctx: HttpContext) => boolean | Promise<boolean>) | undefined;
  readonly #ownsDefaultStore: boolean;
  #store: SessionStore<object> | undefined;

  constructor(config?: boolean | SessionOptions<object>) {
    if (config === false) {
      this.enabled = false;
      this.eager = false;
      this.lifecycleHook = undefined;
      this.#name = DEFAULT_COOKIE_NAME;
      this.#ttlMs = DEFAULT_TTL_MS;
      this.#maxEntries = DEFAULT_MAX_ENTRIES;
      this.#secret = undefined;
      this.#cookieOpts = {};
      this.#rolling = false;
      this.#saveUninitialized = false;
      this.#genId = undefined;
      this.#skip = undefined;
      this.#ownsDefaultStore = false;
      return;
    }

    const options: SessionOptions<object> = config === undefined || config === true ? {} : config;
    if (config !== undefined && config !== true) {
      assertSessionOptionKeys(options);
    }

    const name = options.name ?? DEFAULT_COOKIE_NAME;
    if (typeof name !== "string" || !name.trim()) {
      throw new HttpDefinitionError("HttpModule.session name must be a non-empty string.");
    }
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    checkPosFinite(ttlMs, "HttpModule.session ttlMs must be a positive finite number.");
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    checkPosInt(maxEntries, "HttpModule.session maxEntries must be a positive integer.");
    if (options.secret !== undefined) validateSecrets(options.secret);
    if (options.genId !== undefined && typeof options.genId !== "function") {
      throw new HttpDefinitionError("HttpModule.session genId must be a function.");
    }
    if (options.skip !== undefined && typeof options.skip !== "function") {
      throw new HttpDefinitionError("HttpModule.session skip must be a function.");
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

    this.enabled = true;
    this.#name = name;
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#secret = options.secret;
    this.#cookieOpts = cookieOpts;
    this.#rolling = options.rolling === true;
    this.#saveUninitialized = options.saveUninitialized === true;
    this.#genId = options.genId;
    this.#skip = options.skip;
    this.#ownsDefaultStore = options.store === undefined;
    this.#store = options.store;

    this.eager =
      options.store !== undefined ||
      this.#rolling ||
      this.#saveUninitialized ||
      this.#skip !== undefined;

    this.lifecycleHook = this.eager
      ? {
          name: "sunx:http:session-core",
          handle: (ctx, next) => this.#handleEager(ctx as SessionCarrier, next),
        }
      : undefined;
  }

  #getStore(): SessionStore<object> {
    return (this.#store ??= new MemorySessionStore<object>(this.#maxEntries));
  }

  #makeIdFactory(ctx: HttpContext): () => string {
    const genId = this.#genId;
    return () => {
      const id = genId ? genId(ctx) : defaultGenId();
      if (typeof id !== "string" || id.length === 0) {
        throw new HttpDefinitionError("HttpModule.session genId must return a non-empty string.");
      }
      return id;
    };
  }

  #readIncomingId(ctx: HttpContext): string | undefined {
    return this.#secret !== undefined
      ? ctx.cookies.getSigned(this.#name, this.#secret)
      : ctx.cookies.get(this.#name);
  }

  #writeCookie(ctx: HttpContext, id: string): void {
    if (this.#secret !== undefined) {
      ctx.cookies.setSigned(this.#name, id, this.#secret, this.#cookieOpts);
    } else {
      ctx.cookies.set(this.#name, id, this.#cookieOpts);
    }
  }

  /** Lazily resolves a session synchronously (used in default zero-overhead `MemorySessionStore` mode). */
  resolveSync(ctx: HttpContext): HttpSession {
    if (!this.enabled) {
      throw new HttpDefinitionError(
        "HTTP session is disabled (HttpModuleOptions.session is set to false).",
      );
    }
    const makeId = this.#makeIdFactory(ctx);
    const incomingId = this.#readIncomingId(ctx);
    let record: SessionRecord<object> | undefined;
    if (incomingId) {
      const loaded = this.#getStore().get(incomingId);
      if (isThenable(loaded)) {
        throw new HttpDefinitionError(
          "Async SessionStore must be configured via HttpModule.forRoot({ session: { store } }).",
        );
      }
      record = loaded;
    }
    return incomingId && record !== undefined && record.expiresAt > Date.now()
      ? new HttpSession<SessionData>(incomingId, makeId, record.data as SessionData, false)
      : new HttpSession<SessionData>(makeId(), makeId, undefined, true);
  }

  /** Commits session mutations synchronously right before `CookieJar.apply()`. */
  commitSync(ctx: HttpContext, sess: HttpSession): void {
    if (!this.enabled) return;
    const meta = getSessionCommitState(sess);
    if (!meta) return;
    const store = this.#getStore();
    const obsolete = meta.obsoleteIds;

    if (sess.isDestroyed) {
      for (let i = 0; i < obsolete.length; i++) {
        void store.delete(obsolete[i]!);
      }
      ctx.cookies.delete(this.#name, this.#cookieOpts);
      return;
    }

    const shouldSave =
      meta.dataChanged || (sess.isNew && this.#saveUninitialized) || meta.regenerated;
    if (shouldSave) {
      for (let i = 0; i < obsolete.length; i++) {
        const oldId = obsolete[i]!;
        if (oldId !== sess.id) void store.delete(oldId);
      }
      void store.set(sess.id, snapshotSessionRecord(meta, Date.now() + this.#ttlMs), this.#ttlMs);
      this.#writeCookie(ctx, sess.id);
      return;
    }

    const shouldTouch = !sess.isNew && (meta.touched || this.#rolling);
    if (shouldTouch) {
      const expiresAt = Date.now() + this.#ttlMs;
      if (store.touch) {
        void store.touch(sess.id, expiresAt, this.#ttlMs);
      } else {
        void store.set(sess.id, snapshotSessionRecord(meta, expiresAt), this.#ttlMs);
      }
      this.#writeCookie(ctx, sess.id);
    }
  }

  async commitAsync(ctx: HttpContext, sess: HttpSession): Promise<void> {
    const meta = getSessionCommitState(sess);
    if (!meta) return;
    const store = this.#getStore();
    const obsolete = meta.obsoleteIds;

    if (sess.isDestroyed) {
      for (let i = 0; i < obsolete.length; i++) {
        await store.delete(obsolete[i]!);
      }
      ctx.cookies.delete(this.#name, this.#cookieOpts);
      return;
    }

    const shouldSave =
      meta.dataChanged || (sess.isNew && this.#saveUninitialized) || meta.regenerated;
    if (shouldSave) {
      for (let i = 0; i < obsolete.length; i++) {
        const oldId = obsolete[i]!;
        if (oldId !== sess.id) await store.delete(oldId);
      }
      await store.set(sess.id, snapshotSessionRecord(meta, Date.now() + this.#ttlMs), this.#ttlMs);
      this.#writeCookie(ctx, sess.id);
      return;
    }

    const shouldTouch = !sess.isNew && (meta.touched || this.#rolling);
    if (shouldTouch) {
      const expiresAt = Date.now() + this.#ttlMs;
      if (store.touch) {
        await store.touch(sess.id, expiresAt, this.#ttlMs);
      } else {
        await store.set(sess.id, snapshotSessionRecord(meta, expiresAt), this.#ttlMs);
      }
      this.#writeCookie(ctx, sess.id);
    }
  }

  async #runEager(ctx: SessionCarrier, proceed: HttpNext): Promise<Response> {
    const makeId = this.#makeIdFactory(ctx);
    const incomingId = this.#readIncomingId(ctx);
    const store = this.#getStore();
    let record: SessionRecord<object> | undefined;
    if (incomingId) {
      const loaded = store.get(incomingId);
      record = isThenable(loaded) ? await loaded : loaded;
    }
    const sess =
      incomingId && record !== undefined && record.expiresAt > Date.now()
        ? new HttpSession<SessionData>(incomingId, makeId, record.data as SessionData, false)
        : new HttpSession<SessionData>(makeId(), makeId, undefined, true);

    ctx._attachSession?.(sess, true);
    try {
      return await proceed();
    } finally {
      await this.commitAsync(ctx, sess);
    }
  }

  async #awaitSkip(
    pending: PromiseLike<boolean>,
    ctx: SessionCarrier,
    proceed: HttpNext,
  ): Promise<Response> {
    return (await pending) ? proceed() : this.#runEager(ctx, proceed);
  }

  #handleEager(ctx: SessionCarrier, next: HttpNext): Response | Promise<Response> {
    if (this.#skip) {
      const s = this.#skip(ctx);
      if (isThenable(s)) return this.#awaitSkip(s, ctx, next);
      if (s) return next();
    }
    return this.#runEager(ctx, next);
  }

  dispose(): Promise<void> | undefined {
    if (!this.#store) return undefined;
    if (!this.#ownsDefaultStore && typeof this.#store.dispose !== "function") return undefined;
    const out = this.#store.dispose?.();
    return isThenable(out) ? Promise.resolve(out) : undefined;
  }
}

/** Shared stateless fallback manager for standalone `RequestContext` instances in unit tests. */
export const DEFAULT_STANDALONE_SESSION_MANAGER = new SessionManager();

export function createSessionManager(config?: boolean | SessionOptions<object>): SessionManager {
  if (config !== undefined && typeof config !== "boolean" && typeof config !== "object") {
    throw new HttpDefinitionError("HttpModule.session options must be a boolean or object.");
  }
  return new SessionManager(config);
}
