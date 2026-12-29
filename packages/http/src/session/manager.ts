// @sunxjs/transform-ignore
import { isArray, isFunc, isString, isThenableObject } from "@sunxjs/core/internal";
import {
  assertCookieOptions,
  normalizeCookieSecrets,
  type CookieOptions,
} from "../cookies/index.ts";
import { HttpDefinitionError } from "../errors/index.ts";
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
  "ttl",
  "store",
  "maxEntries",
  "cookie",
  "rolling",
  "saveUninitialized",
  "genId",
  "skip",
] as const;

function assertSessionOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || isArray(options)) {
    throw new HttpDefinitionError("HttpModule.session options must be a boolean or object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`HttpModule.session: unknown option "${key}".`);
    }
  }
}

const DEFAULT_COOKIE_OPTS: CookieOptions = Object.freeze({
  path: "/",
  httpOnly: true,
  sameSite: "lax",
  maxAge: Math.floor(DEFAULT_TTL_MS / 1_000),
});

const idRandomScratch = new Uint8Array(32);

const defaultGenId = (): string =>
  crypto.getRandomValues(idRandomScratch).toBase64({ alphabet: "base64url", omitPadding: true });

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
  readonly lifecycleHook: HttpMiddleware<false> | undefined;
  readonly #name: string;
  readonly #ttl: number;
  readonly #maxEntries: number;
  readonly #secrets: readonly string[] | undefined;
  readonly #cookieOpts: CookieOptions;
  readonly #rolling: boolean;
  readonly #saveUninitialized: boolean;
  readonly #genId: ((ctx: HttpContext) => string) | undefined;
  readonly #skip: ((ctx: HttpContext) => boolean | Promise<boolean>) | undefined;
  readonly #commitLocks = new Map<string, Promise<void>>();
  #store: SessionStore<object> | undefined;

  constructor(config?: boolean | SessionOptions<object>) {
    if (config === false) {
      this.enabled = false;
      this.eager = false;
      this.lifecycleHook = undefined;
      this.#name = DEFAULT_COOKIE_NAME;
      this.#ttl = DEFAULT_TTL_MS;
      this.#maxEntries = DEFAULT_MAX_ENTRIES;
      this.#secrets = undefined;
      this.#cookieOpts = {};
      this.#rolling = false;
      this.#saveUninitialized = false;
      this.#genId = undefined;
      this.#skip = undefined;
      return;
    }

    if (config === undefined || config === true) {
      this.enabled = true;
      this.eager = false;
      this.lifecycleHook = undefined;
      this.#name = DEFAULT_COOKIE_NAME;
      this.#ttl = DEFAULT_TTL_MS;
      this.#maxEntries = DEFAULT_MAX_ENTRIES;
      this.#secrets = undefined;
      this.#cookieOpts = DEFAULT_COOKIE_OPTS;
      this.#rolling = false;
      this.#saveUninitialized = false;
      this.#genId = undefined;
      this.#skip = undefined;
      this.#store = undefined;
      return;
    }

    const options: SessionOptions<object> = config;
    assertSessionOptionKeys(options);

    const name = options.name ?? DEFAULT_COOKIE_NAME;
    if (!isString(name) || !name.trim()) {
      throw new HttpDefinitionError("HttpModule.session name must be a non-empty string.");
    }
    const ttl = options.ttl ?? DEFAULT_TTL_MS;
    checkPosFinite(ttl, "HttpModule.session ttl must be a positive finite number.");
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    checkPosInt(maxEntries, "HttpModule.session maxEntries must be a positive integer.");
    const secrets =
      options.secret !== undefined ? normalizeCookieSecrets(options.secret, "Session") : undefined;
    if (options.genId !== undefined && !isFunc(options.genId)) {
      throw new HttpDefinitionError("HttpModule.session genId must be a function.");
    }
    if (options.skip !== undefined && !isFunc(options.skip)) {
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
      cookieOpts.maxAge = Math.floor(ttl / 1_000);
    }
    assertCookieOptions(name, cookieOpts, "Session cookie");

    this.enabled = true;
    this.#name = name;
    this.#ttl = ttl;
    this.#maxEntries = maxEntries;
    this.#secrets = secrets;
    this.#cookieOpts = cookieOpts;
    this.#rolling = options.rolling === true;
    this.#saveUninitialized = options.saveUninitialized === true;
    this.#genId = options.genId;
    this.#skip = options.skip;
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
      if (!isString(id) || id.length === 0) {
        throw new HttpDefinitionError("HttpModule.session genId must return a non-empty string.");
      }
      return id;
    };
  }

  #readIncomingId(ctx: HttpContext): string | undefined {
    return this.#secrets !== undefined
      ? ctx.cookies._getSignedTrusted(this.#name, this.#secrets)
      : ctx.cookies.get(this.#name);
  }

  #writeCookie(ctx: HttpContext, id: string): void {
    if (this.#secrets !== undefined) {
      ctx.cookies._setSignedTrusted(this.#name, id, this.#secrets[0]!, this.#cookieOpts);
    } else {
      ctx.cookies._setTrusted(this.#name, id, this.#cookieOpts);
    }
  }

  #deleteCookie(ctx: HttpContext): void {
    ctx.cookies._deleteTrusted(this.#name, this.#cookieOpts);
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
      if (isThenableObject(loaded)) {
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
      this.#deleteCookie(ctx);
      return;
    }

    const shouldSave =
      meta.dataChanged || (sess.isNew && this.#saveUninitialized) || meta.regenerated;
    if (shouldSave) {
      for (let i = 0; i < obsolete.length; i++) {
        const oldId = obsolete[i]!;
        if (oldId !== sess.id) void store.delete(oldId);
      }
      let latestStored: SessionRecord<object> | undefined;
      if (meta.persisted && !meta.cleared && !meta.regenerated) {
        const current = store.get(sess.id);
        if (!isThenableObject(current) && current !== undefined && current.expiresAt > Date.now()) {
          latestStored = current;
        }
      }
      void store.set(
        sess.id,
        snapshotSessionRecord(meta, Date.now() + this.#ttl, latestStored),
        this.#ttl,
      );
      this.#writeCookie(ctx, sess.id);
      return;
    }

    const shouldTouch = !sess.isNew && (meta.touched || this.#rolling);
    if (shouldTouch) {
      const expiresAt = Date.now() + this.#ttl;
      if (store.touch) {
        void store.touch(sess.id, expiresAt, this.#ttl);
      } else {
        void store.set(sess.id, snapshotSessionRecord(meta, expiresAt), this.#ttl);
      }
      this.#writeCookie(ctx, sess.id);
    }
  }

  async #withCommitLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#commitLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.#commitLocks.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#commitLocks.get(id) === tail) {
        this.#commitLocks.delete(id);
      }
    }
  }

  async commitAsync(ctx: HttpContext, sess: HttpSession): Promise<void> {
    const meta = getSessionCommitState(sess);
    if (!meta) return;
    const store = this.#getStore();
    const obsolete = meta.obsoleteIds;

    if (sess.isDestroyed) {
      await this.#withCommitLock(sess.id, async () => {
        for (let i = 0; i < obsolete.length; i++) {
          await store.delete(obsolete[i]!);
        }
      });
      this.#deleteCookie(ctx);
      return;
    }

    const shouldSave =
      meta.dataChanged || (sess.isNew && this.#saveUninitialized) || meta.regenerated;
    if (shouldSave) {
      await this.#withCommitLock(sess.id, async () => {
        for (let i = 0; i < obsolete.length; i++) {
          const oldId = obsolete[i]!;
          if (oldId !== sess.id) await store.delete(oldId);
        }
        let latestStored: SessionRecord<object> | undefined;
        if (meta.persisted && !meta.cleared && !meta.regenerated) {
          const loaded = store.get(sess.id);
          const current = isThenableObject(loaded) ? await loaded : loaded;
          if (current !== undefined && current.expiresAt > Date.now()) {
            latestStored = current;
          }
        }
        await store.set(
          sess.id,
          snapshotSessionRecord(meta, Date.now() + this.#ttl, latestStored),
          this.#ttl,
        );
      });
      this.#writeCookie(ctx, sess.id);
      return;
    }

    const shouldTouch = !sess.isNew && (meta.touched || this.#rolling);
    if (shouldTouch) {
      await this.#withCommitLock(sess.id, async () => {
        const expiresAt = Date.now() + this.#ttl;
        if (store.touch) {
          await store.touch(sess.id, expiresAt, this.#ttl);
        } else {
          let latestStored: SessionRecord<object> | undefined;
          if (meta.persisted && !meta.cleared && !meta.regenerated) {
            const loaded = store.get(sess.id);
            const current = isThenableObject(loaded) ? await loaded : loaded;
            if (current !== undefined && current.expiresAt > Date.now()) {
              latestStored = current;
            }
          }
          await store.set(sess.id, snapshotSessionRecord(meta, expiresAt, latestStored), this.#ttl);
        }
      });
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
      record = isThenableObject(loaded) ? await loaded : loaded;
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
      if (isThenableObject(s)) return this.#awaitSkip(s, ctx, next);
      if (s) return next();
    }
    return this.#runEager(ctx, next);
  }

  dispose(): Promise<void> | undefined {
    if (!this.#store || !isFunc(this.#store.dispose)) return undefined;
    const out = this.#store.dispose();
    return isThenableObject(out) ? Promise.resolve(out) : undefined;
  }
}

/** Shared stateless fallback manager for standalone `RequestContext` instances in unit tests. */
export const DEFAULT_STANDALONE_SESSION_MANAGER = /* @__PURE__ */ new SessionManager();

export function createSessionManager(config?: boolean | SessionOptions<object>): SessionManager {
  return new SessionManager(config);
}
