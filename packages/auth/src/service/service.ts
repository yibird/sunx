import {
  createLogger,
  packageLogger,
  type Disposable,
  type EventBus,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import {
  assertDurationMs,
  assertNonNegativeDurationMs,
  systemAuthClock,
  type AuthClock,
  type AuthConcurrencyPolicy,
  type AuthMode,
  type AuthObservation,
  type AuthObservationOutcome,
  type AuthObserver,
  type AuthOperationKind,
  type AuthSchema,
  type AuthSession,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { signJwt, verifyJwt } from "../crypto/jwt.ts";
import { generateOpaqueToken, sha256Base64Url, timingSafeEqualString } from "../crypto/token.ts";
import { DEFAULT_AUTH, type AuthDefinition } from "../define-auth.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
  type AuthUnauthenticatedReason,
} from "../errors.ts";
import { AUTH_EVENTS } from "../events.ts";
import { evaluatePermissions, evaluateRoles, type AuthPolicy } from "../rbac.ts";
import { MemoryAuthStore } from "../stores/memory.ts";
import {
  isObjectLike,
  normalizeJwtConfig,
  parseOpaqueToken,
  toPublicSession,
  validateAuthServiceOptions,
} from "./options.ts";
import { AuthRbacCache } from "./rbac-cache.ts";
import {
  DEFAULT_PERMISSION_CACHE_TTL_MS,
  DEFAULT_RENEW_THROTTLE_MS,
  DEFAULT_TOKEN_BYTE_LENGTH,
  DEFAULT_TOMBSTONE_TTL_MS,
  DEFAULT_TTL_MS,
  TELEMETRY_ATTACH,
  TELEMETRY_KIND,
  TELEMETRY_SOURCE,
  type AuthenticateResult,
  type AuthJwtPayload,
  type AuthServiceOptions,
  type LoginOptions,
  type LoginResult,
  type NormalizedJwtConfig,
  type PermissionCheckOptions,
  type RoleCheckOptions,
  type VerifyDetailedResult,
  type VerifyOptions,
} from "./types.ts";

const authTelemetryAttachers = new WeakMap<AuthService<any>, (observer: AuthObserver) => void>();

/**
 * `@sunxjs/auth` 核心认证与鉴权服务：
 * - 支持有状态随机令牌、纯无状态 JWT 与混合 JWT 三种模式；
 * - 配置校验位于 `./options.ts`，RBAC 缓存与 singleflight 去重位于 `./rbac-cache.ts`。
 */
export class AuthService<TSchema extends AuthSchema = AuthSchema>
  implements OnModuleDestroy, OnApplicationShutdown, Disposable, AsyncDisposable
{
  readonly #auth: AuthDefinition<TSchema>;
  readonly #mode: AuthMode;
  readonly #store: AuthStore | undefined;
  readonly #ownsStore: boolean;
  readonly #ttlMs: number;
  readonly #activeTimeoutMs: number | undefined;
  readonly #renewThrottleMs: number;
  readonly #tombstoneTtlMs: number;
  readonly #tokenByteLength: number;
  readonly #tokenPrefix: string;
  readonly #concurrencyPolicy: AuthConcurrencyPolicy;
  readonly #maxSessions: number | undefined;
  readonly #jwt: NormalizedJwtConfig | undefined;
  readonly #rbacCache: AuthRbacCache<TSchema>;
  readonly #clock: AuthClock;
  readonly #logger: Logger;
  readonly #eventBus: EventBus | undefined;
  readonly #observers: AuthObserver[];
  readonly #observerSources = new Set<unknown>();
  readonly #loginLocks = new Map<string, Promise<void>>();
  #closed = false;

  constructor(options: AuthServiceOptions<TSchema> = {}) {
    validateAuthServiceOptions(options);

    this.#auth = (options.auth ?? DEFAULT_AUTH) as AuthDefinition<TSchema>;
    this.#mode = options.mode ?? "stateful";
    this.#clock = options.clock ?? systemAuthClock;
    this.#ttlMs = options.ttl === undefined ? DEFAULT_TTL_MS : assertDurationMs(options.ttl, "ttl");
    this.#activeTimeoutMs =
      options.activeTimeout === undefined
        ? undefined
        : assertDurationMs(options.activeTimeout, "activeTimeout");
    this.#renewThrottleMs =
      options.renewThrottle === undefined
        ? DEFAULT_RENEW_THROTTLE_MS
        : assertNonNegativeDurationMs(options.renewThrottle, "renewThrottle");
    this.#tombstoneTtlMs =
      options.tombstoneTtl === undefined
        ? DEFAULT_TOMBSTONE_TTL_MS
        : assertNonNegativeDurationMs(options.tombstoneTtl, "tombstoneTtl");
    this.#tokenByteLength = options.tokenByteLength ?? DEFAULT_TOKEN_BYTE_LENGTH;
    this.#tokenPrefix = options.tokenPrefix ?? "";
    this.#concurrencyPolicy = options.concurrency?.policy ?? "allow";
    this.#maxSessions = options.concurrency?.maxSessions;

    if (this.#mode === "jwt" || this.#mode === "hybrid-jwt") {
      this.#jwt = normalizeJwtConfig(options.jwt);
    }

    if (this.#mode === "stateful" || this.#mode === "hybrid-jwt") {
      if (options.store !== undefined) {
        this.#store = options.store;
        this.#ownsStore = options.ownsStore ?? false;
      } else {
        this.#store = new MemoryAuthStore({ clock: this.#clock });
        this.#ownsStore = true;
      }
    } else {
      this.#store = options.store;
      this.#ownsStore = options.ownsStore ?? false;
    }

    this.#logger = options.logger
      ? packageLogger(options.logger, "auth")
      : createLogger({ level: "silent" });
    this.#rbacCache = new AuthRbacCache<TSchema>(
      this.#auth.realm,
      options.resolveRoles,
      options.resolvePermissions,
      options.permissionCache?.cache,
      options.permissionCache?.ttl === undefined
        ? DEFAULT_PERMISSION_CACHE_TTL_MS
        : assertDurationMs(options.permissionCache.ttl, "permissionCache.ttl"),
      options.permissionCache?.keyPrefix ?? "sunx:auth:authz",
      (msg, ctx) => this.#warn(msg, ctx),
    );
    this.#eventBus = options.eventBus;
    this.#observers = [...(options.observers ?? [])];
    for (const obs of this.#observers) {
      const source = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      if (source !== undefined) this.#observerSources.add(source);
    }
    authTelemetryAttachers.set(this, (observer: AuthObserver) => {
      if (!observer || typeof observer !== "object" || typeof observer.onOperation !== "function") {
        throw new AuthConfigurationError("Auth telemetry observer must implement onOperation().");
      }
      const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      if (source !== undefined) {
        if (this.#observerSources.has(source)) return;
        this.#observerSources.add(source);
      } else if (this.#observers.includes(observer)) {
        return;
      }
      this.#observers.push(observer);
    });
  }

  get auth(): AuthDefinition<TSchema> {
    return this.#auth;
  }

  get realm(): TSchema["realm"] {
    return this.#auth.realm;
  }

  get mode(): AuthMode {
    return this.#mode;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  get activeTimeoutMs(): number | undefined {
    return this.#activeTimeoutMs;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async login(
    subjectId: TSchema["subjectId"],
    options: LoginOptions<TSchema> = {},
  ): Promise<LoginResult<TSchema>> {
    this.#assertOpen();
    if (typeof subjectId !== "string" || subjectId.trim().length === 0) {
      throw new AuthConfigurationError("subjectId must be a non-empty string.");
    }
    const startedAt = performance.now();
    try {
      const result = await this.#withSubjectLoginLock(subjectId, () =>
        this.#loginLocked(subjectId, options),
      );
      this.#observe("login", "success", startedAt);
      return result;
    } catch (error) {
      this.#observe("login", "error", startedAt, undefined, error);
      throw error;
    }
  }

  async #loginLocked(
    subjectId: TSchema["subjectId"],
    options: LoginOptions<TSchema>,
  ): Promise<LoginResult<TSchema>> {
    const now = this.#clock.now();
    const ttlMs = options.ttl === undefined ? this.#ttlMs : assertDurationMs(options.ttl, "ttl");
    const activeTimeoutMs =
      options.activeTimeout === undefined
        ? this.#activeTimeoutMs
        : assertDurationMs(options.activeTimeout, "activeTimeout");
    const expiresAt = now + ttlMs;
    const activeExpiresAt =
      activeTimeoutMs === undefined ? undefined : Math.min(expiresAt, now + activeTimeoutMs);
    const data = Object.freeze({ ...options.data }) as Readonly<TSchema["data"]>;
    const device = options.device;
    const sessionId = Bun.randomUUIDv7();

    if (this.#mode === "jwt") {
      const token = await this.#signSessionJwt(sessionId, subjectId, ttlMs, device, data);
      const session: AuthSession<TSchema> = Object.freeze({
        sessionId,
        realm: this.realm,
        subjectId,
        ...(device === undefined ? {} : { device }),
        data,
        createdAt: now,
        lastActiveAt: now,
        expiresAt,
      });
      this.#emit(AUTH_EVENTS.SessionLoggedIn, {
        realm: this.realm,
        sessionId,
        subjectId,
        ...(device === undefined ? {} : { device }),
        expiresAt,
        replacedSessionIds: Object.freeze([]),
        timestamp: now,
      });
      return Object.freeze({ token, session, replacedSessionIds: Object.freeze([]) });
    }

    const store = this.#requireStore();
    const existing = await this.#callStore("listSubjectSessions", () =>
      store.listSubjectSessions(this.realm, subjectId),
    );

    const toReplace: AuthSessionRecord[] = [];
    const remaining: AuthSessionRecord[] = [];
    for (const rec of existing) {
      if (this.#concurrencyPolicy === "replace-all") {
        toReplace.push(rec);
      } else if (this.#concurrencyPolicy === "replace-same-device" && rec.device === device) {
        toReplace.push(rec);
      } else {
        remaining.push(rec);
      }
    }

    if (this.#maxSessions !== undefined && remaining.length >= this.#maxSessions) {
      const overflow = remaining.length - this.#maxSessions + 1;
      for (let i = 0; i < overflow; i++) {
        const victim = remaining[i];
        if (victim) toReplace.push(victim);
      }
    }

    let token: string;
    let tokenHash: string;
    if (this.#mode === "hybrid-jwt") {
      token = await this.#signSessionJwt(sessionId, subjectId, ttlMs, device, data);
      tokenHash = sha256Base64Url(token);
    } else {
      const secret = generateOpaqueToken({ byteLength: this.#tokenByteLength });
      token = `${this.#tokenPrefix}${sessionId}.${secret}`;
      tokenHash = sha256Base64Url(secret);
    }

    const record: AuthSessionRecord = Object.freeze({
      sessionId,
      realm: this.realm,
      subjectId,
      tokenHash,
      ...(device === undefined ? {} : { device }),
      data,
      createdAt: now,
      lastActiveAt: now,
      expiresAt,
      ...(activeExpiresAt === undefined ? {} : { activeExpiresAt }),
      status: "active",
    });

    const physicalTtlMs = ttlMs + this.#tombstoneTtlMs;
    await this.#callStore("setSession", () => store.setSession(record, physicalTtlMs));

    const replacedSessionIds: string[] = [];
    for (const victim of toReplace) {
      await this.#writeRevokedTombstone(store, victim, "replaced", now);
      replacedSessionIds.push(victim.sessionId);
      this.#emit(AUTH_EVENTS.SessionReplaced, {
        realm: this.realm,
        sessionId: victim.sessionId,
        subjectId: victim.subjectId,
        ...(victim.device === undefined ? {} : { device: victim.device }),
        replacedBySessionId: sessionId,
        timestamp: now,
      });
    }

    const session = toPublicSession<TSchema>(record);
    const frozenReplaced = Object.freeze(replacedSessionIds);
    this.#emit(AUTH_EVENTS.SessionLoggedIn, {
      realm: this.realm,
      sessionId,
      subjectId,
      ...(device === undefined ? {} : { device }),
      expiresAt,
      ...(activeExpiresAt === undefined ? {} : { activeExpiresAt }),
      replacedSessionIds: frozenReplaced,
      timestamp: now,
    });

    return Object.freeze({ token, session, replacedSessionIds: frozenReplaced });
  }

  async verify(token: string, options: VerifyOptions = {}): Promise<AuthSession<TSchema>> {
    const detailed = await this.verifyDetailed(token, options);
    return detailed.session;
  }

  async verifyDetailed(
    token: string,
    options: VerifyOptions = {},
  ): Promise<VerifyDetailedResult<TSchema>> {
    this.#assertOpen();
    const startedAt = performance.now();
    try {
      const result = await this.#verifyInternal(token, options);
      this.#observe("verify", "success", startedAt);
      return result;
    } catch (error) {
      if (error instanceof AuthUnauthenticatedError) {
        this.#emit(AUTH_EVENTS.TokenRejected, {
          realm: this.realm,
          reason: error.reason,
          ...(error.sessionId === undefined ? {} : { sessionId: error.sessionId }),
          timestamp: this.#clock.now(),
        });
        this.#observe("verify", "denied", startedAt, error.reason, error);
      } else {
        this.#observe("verify", "error", startedAt, undefined, error);
      }
      throw error;
    }
  }

  async authenticate(
    token: string | null | undefined,
    options: VerifyOptions = {},
  ): Promise<AuthenticateResult<TSchema>> {
    if (token === null || token === undefined || token.trim().length === 0) {
      return Object.freeze({
        ok: false,
        error: new AuthUnauthenticatedError("not_logged_in", { realm: this.realm }),
      });
    }
    try {
      const { session, renewed } = await this.verifyDetailed(token, options);
      return Object.freeze({ ok: true, session, renewed });
    } catch (error) {
      if (error instanceof AuthUnauthenticatedError) {
        return Object.freeze({ ok: false, error });
      }
      throw error;
    }
  }

  async #verifyInternal(
    token: string,
    options: VerifyOptions,
  ): Promise<VerifyDetailedResult<TSchema>> {
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new AuthUnauthenticatedError("not_logged_in", { realm: this.realm });
    }
    const raw = token.trim();

    if (this.#mode === "jwt") {
      const session = await this.#verifyStatelessJwt(raw);
      return Object.freeze({ session, renewed: false });
    }

    const store = this.#requireStore();
    const now = this.#clock.now();
    let sessionId: string;
    let presentedHash: string;

    if (this.#mode === "hybrid-jwt") {
      const verified = await this.#verifyJwtClaims(raw);
      if (typeof verified.payload.jti !== "string" || verified.payload.jti.length === 0) {
        throw new AuthUnauthenticatedError("invalid_token", {
          realm: this.realm,
          message: "Hybrid JWT is missing jti claim.",
        });
      }
      sessionId = verified.payload.jti;
      presentedHash = sha256Base64Url(raw);
    } else {
      const parsed = parseOpaqueToken(raw, this.#tokenPrefix);
      if (!parsed) throw new AuthUnauthenticatedError("invalid_token", { realm: this.realm });
      sessionId = parsed.sessionId;
      presentedHash = sha256Base64Url(parsed.secret);
    }

    const record = await this.#callStore("getSession", () =>
      store.getSession(this.realm, sessionId),
    );
    if (!record) throw new AuthUnauthenticatedError("invalid_token", { realm: this.realm });

    // 先以常量时间比对 tokenHash，防止攻击者枚举 sessionId 探测墓碑状态。
    if (!timingSafeEqualString(record.tokenHash, presentedHash)) {
      throw new AuthUnauthenticatedError("invalid_token", { realm: this.realm });
    }

    if (record.status === "kicked") {
      throw new AuthUnauthenticatedError("kicked", { realm: this.realm, sessionId });
    }
    if (record.status === "replaced") {
      throw new AuthUnauthenticatedError("replaced", { realm: this.realm, sessionId });
    }
    if (now >= record.expiresAt) {
      if (this.#tombstoneTtlMs === 0) {
        await this.#safeDeleteSession(store, record.sessionId, record.subjectId);
      }
      throw new AuthUnauthenticatedError("expired", { realm: this.realm, sessionId });
    }
    if (record.activeExpiresAt !== undefined && now >= record.activeExpiresAt) {
      if (this.#tombstoneTtlMs === 0) {
        await this.#safeDeleteSession(store, record.sessionId, record.subjectId);
      }
      throw new AuthUnauthenticatedError("inactive", { realm: this.realm, sessionId });
    }

    const shouldRenew = options.renew !== false && record.activeExpiresAt !== undefined;
    if (shouldRenew) {
      const activeWindowMs =
        this.#activeTimeoutMs ?? Math.max(1, record.activeExpiresAt! - record.lastActiveAt);
      const effectiveThrottleMs = Math.min(this.#renewThrottleMs, Math.floor(activeWindowMs / 3));
      if (now - record.lastActiveAt >= effectiveThrottleMs) {
        const nextActiveExpiresAt = Math.min(record.expiresAt, now + activeWindowMs);
        const updatedRecord: AuthSessionRecord = Object.freeze({
          ...record,
          lastActiveAt: now,
          activeExpiresAt: nextActiveExpiresAt,
        });
        const remainingPhysicalTtl = Math.max(1, record.expiresAt - now + this.#tombstoneTtlMs);
        if (typeof store.touchSession === "function") {
          const touched = await this.#callStore("touchSession", () =>
            store.touchSession!(
              this.realm,
              record.sessionId,
              {
                lastActiveAt: now,
                expiresAt: record.expiresAt,
                activeExpiresAt: nextActiveExpiresAt,
              },
              remainingPhysicalTtl,
            ),
          );
          if (!touched) {
            const latest = await this.#callStore("getSession", () =>
              store.getSession(this.realm, record.sessionId),
            );
            if (latest && timingSafeEqualString(latest.tokenHash, presentedHash)) {
              if (latest.status === "kicked") {
                throw new AuthUnauthenticatedError("kicked", { realm: this.realm, sessionId });
              }
              if (latest.status === "replaced") {
                throw new AuthUnauthenticatedError("replaced", { realm: this.realm, sessionId });
              }
            }
            throw new AuthUnauthenticatedError("expired", { realm: this.realm, sessionId });
          }
        } else {
          await this.#callStore("setSession", () =>
            store.setSession(updatedRecord, remainingPhysicalTtl),
          );
        }
        this.#emit(AUTH_EVENTS.SessionRenewed, {
          realm: this.realm,
          sessionId: updatedRecord.sessionId,
          subjectId: updatedRecord.subjectId,
          ...(updatedRecord.device === undefined ? {} : { device: updatedRecord.device }),
          lastActiveAt: now,
          activeExpiresAt: nextActiveExpiresAt,
          timestamp: now,
        });
        this.#observe("renew", "success", performance.now());
        return Object.freeze({ session: toPublicSession<TSchema>(updatedRecord), renewed: true });
      }
    }

    return Object.freeze({ session: toPublicSession<TSchema>(record), renewed: false });
  }

  async logout(sessionId: string): Promise<boolean> {
    this.#assertOpen();
    this.#assertStatefulOperation("logout");
    const store = this.#requireStore();
    const startedAt = performance.now();
    try {
      const existing = await this.#callStore("getSession", () =>
        store.getSession(this.realm, sessionId),
      );
      const deleted = await this.#callStore("deleteSession", () =>
        store.deleteSession(this.realm, sessionId, existing?.subjectId),
      );
      if (deleted) {
        this.#emit(AUTH_EVENTS.SessionLoggedOut, {
          realm: this.realm,
          sessionId,
          ...(existing?.subjectId === undefined ? {} : { subjectId: existing.subjectId }),
          ...(existing?.device === undefined ? {} : { device: existing.device }),
          timestamp: this.#clock.now(),
        });
      }
      this.#observe("logout", "success", startedAt);
      return deleted;
    } catch (error) {
      this.#observe("logout", "error", startedAt, undefined, error);
      throw error;
    }
  }

  async logoutByToken(token: string): Promise<boolean> {
    this.#assertOpen();
    if (this.#mode === "jwt") return false;
    const auth = await this.authenticate(token, { renew: false });
    if (!auth.ok) return false;
    return this.logout(auth.session.sessionId);
  }

  async logoutAll(
    subjectId: TSchema["subjectId"],
    options: { readonly device?: TSchema["device"] } = {},
  ): Promise<number> {
    this.#assertOpen();
    this.#assertStatefulOperation("logoutAll");
    const store = this.#requireStore();
    const sessions = await this.#callStore("listSubjectSessions", () =>
      store.listSubjectSessions(this.realm, subjectId),
    );
    const targets =
      options.device === undefined
        ? sessions
        : sessions.filter((rec) => rec.device === options.device);
    let count = 0;
    const now = this.#clock.now();
    for (const rec of targets) {
      const deleted = await this.#callStore("deleteSession", () =>
        store.deleteSession(this.realm, rec.sessionId, rec.subjectId),
      );
      if (deleted) {
        count++;
        this.#emit(AUTH_EVENTS.SessionLoggedOut, {
          realm: this.realm,
          sessionId: rec.sessionId,
          subjectId: rec.subjectId,
          ...(rec.device === undefined ? {} : { device: rec.device }),
          timestamp: now,
        });
      }
    }
    return count;
  }

  async kickout(
    subjectId: TSchema["subjectId"],
    options: { readonly device?: TSchema["device"] } = {},
  ): Promise<number> {
    this.#assertOpen();
    this.#assertStatefulOperation("kickout");
    const store = this.#requireStore();
    const startedAt = performance.now();
    try {
      const sessions = await this.#callStore("listSubjectSessions", () =>
        store.listSubjectSessions(this.realm, subjectId),
      );
      const targets =
        options.device === undefined
          ? sessions
          : sessions.filter((rec) => rec.device === options.device);
      const now = this.#clock.now();
      for (const rec of targets) {
        await this.#writeRevokedTombstone(store, rec, "kicked", now);
        this.#emit(AUTH_EVENTS.SessionKicked, {
          realm: this.realm,
          sessionId: rec.sessionId,
          subjectId: rec.subjectId,
          ...(rec.device === undefined ? {} : { device: rec.device }),
          timestamp: now,
        });
      }
      this.#observe("kickout", "success", startedAt);
      return targets.length;
    } catch (error) {
      this.#observe("kickout", "error", startedAt, undefined, error);
      throw error;
    }
  }

  async kickoutSession(sessionId: string): Promise<boolean> {
    this.#assertOpen();
    this.#assertStatefulOperation("kickoutSession");
    const store = this.#requireStore();
    const now = this.#clock.now();
    const existing = await this.#callStore("getSession", () =>
      store.getSession(this.realm, sessionId),
    );
    if (
      !existing ||
      existing.status !== "active" ||
      now >= existing.expiresAt ||
      (existing.activeExpiresAt !== undefined && now >= existing.activeExpiresAt)
    ) {
      return false;
    }
    await this.#writeRevokedTombstone(store, existing, "kicked", now);
    this.#emit(AUTH_EVENTS.SessionKicked, {
      realm: this.realm,
      sessionId: existing.sessionId,
      subjectId: existing.subjectId,
      ...(existing.device === undefined ? {} : { device: existing.device }),
      timestamp: now,
    });
    return true;
  }

  async getSession(sessionId: string): Promise<AuthSession<TSchema> | undefined> {
    this.#assertOpen();
    this.#assertStatefulOperation("getSession");
    const store = this.#requireStore();
    const record = await this.#callStore("getSession", () =>
      store.getSession(this.realm, sessionId),
    );
    const now = this.#clock.now();
    if (
      !record ||
      record.status !== "active" ||
      now >= record.expiresAt ||
      (record.activeExpiresAt !== undefined && now >= record.activeExpiresAt)
    ) {
      return undefined;
    }
    return toPublicSession<TSchema>(record);
  }

  async listSessions(
    subjectId: TSchema["subjectId"],
    options: { readonly device?: TSchema["device"] } = {},
  ): Promise<readonly AuthSession<TSchema>[]> {
    this.#assertOpen();
    this.#assertStatefulOperation("listSessions");
    const store = this.#requireStore();
    const records = await this.#callStore("listSubjectSessions", () =>
      store.listSubjectSessions(this.realm, subjectId),
    );
    const filtered =
      options.device === undefined
        ? records
        : records.filter((rec) => rec.device === options.device);
    return Object.freeze(filtered.map((rec) => toPublicSession<TSchema>(rec)));
  }

  async updateSessionData(
    sessionId: string,
    updater: Partial<TSchema["data"]> | ((current: Readonly<TSchema["data"]>) => TSchema["data"]),
  ): Promise<AuthSession<TSchema> | undefined> {
    this.#assertOpen();
    this.#assertStatefulOperation("updateSessionData");
    const store = this.#requireStore();
    const now = this.#clock.now();
    const existing = await this.#callStore("getSession", () =>
      store.getSession(this.realm, sessionId),
    );
    if (
      !existing ||
      existing.status !== "active" ||
      now >= existing.expiresAt ||
      (existing.activeExpiresAt !== undefined && now >= existing.activeExpiresAt)
    ) {
      return undefined;
    }
    const nextData =
      typeof updater === "function"
        ? updater(existing.data as Readonly<TSchema["data"]>)
        : { ...existing.data, ...updater };
    const updated: AuthSessionRecord = Object.freeze({
      ...existing,
      data: Object.freeze({ ...nextData }),
    });
    const remainingPhysicalTtl = Math.max(1, existing.expiresAt - now + this.#tombstoneTtlMs);
    await this.#callStore("setSession", () => store.setSession(updated, remainingPhysicalTtl));
    return toPublicSession<TSchema>(updated);
  }

  getRoles(session: AuthSession<TSchema>): Promise<readonly TSchema["role"][]> {
    this.#assertOpen();
    return this.#rbacCache.getRoles(session);
  }

  getPermissions(session: AuthSession<TSchema>): Promise<readonly string[]> {
    this.#assertOpen();
    return this.#rbacCache.getPermissions(session);
  }

  invalidateAuthorizationCache(subjectId: TSchema["subjectId"]): Promise<void> {
    this.#assertOpen();
    return this.#rbacCache.invalidate(subjectId);
  }

  async hasRole(
    session: AuthSession<TSchema>,
    roles: TSchema["role"] | readonly TSchema["role"][],
    options: RoleCheckOptions = {},
  ): Promise<boolean> {
    const granted = await this.getRoles(session);
    return evaluateRoles(granted, roles, options.mode ?? "all").allowed;
  }

  async requireRoles(
    session: AuthSession<TSchema>,
    roles: TSchema["role"] | readonly TSchema["role"][],
    options: RoleCheckOptions = {},
  ): Promise<void> {
    const startedAt = performance.now();
    const granted = await this.getRoles(session);
    const result = evaluateRoles(granted, roles, options.mode ?? "all");
    if (!result.allowed) {
      const error = new AuthForbiddenError("missing_role", {
        realm: this.realm,
        subjectId: session.subjectId,
        missingRoles: result.missing,
      });
      this.#emit(AUTH_EVENTS.AuthzDenied, {
        realm: this.realm,
        subjectId: session.subjectId,
        sessionId: session.sessionId,
        reason: "missing_role",
        missingRoles: result.missing,
        timestamp: this.#clock.now(),
      });
      this.#observe("authorize", "denied", startedAt, "missing_role", error);
      throw error;
    }
    this.#observe("authorize", "success", startedAt);
  }

  async hasPermission(
    session: AuthSession<TSchema>,
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options: PermissionCheckOptions<TSchema["role"]> = {},
  ): Promise<boolean> {
    const grantedPermissions = await this.getPermissions(session);
    const firstPass = evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
    });
    if (firstPass.allowed || options.orRole === undefined) return firstPass.allowed;
    const grantedRoles = await this.getRoles(session);
    return evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
      grantedRoles,
      orRole: options.orRole,
    }).allowed;
  }

  async requirePermissions(
    session: AuthSession<TSchema>,
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options: PermissionCheckOptions<TSchema["role"]> = {},
  ): Promise<void> {
    const startedAt = performance.now();
    const grantedPermissions = await this.getPermissions(session);
    let result = evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
    });
    if (!result.allowed && options.orRole !== undefined) {
      const grantedRoles = await this.getRoles(session);
      result = evaluatePermissions(grantedPermissions, permissions, {
        mode: options.mode ?? "all",
        grantedRoles,
        orRole: options.orRole,
      });
    }
    if (!result.allowed) {
      const error = new AuthForbiddenError("missing_permission", {
        realm: this.realm,
        subjectId: session.subjectId,
        missingPermissions: result.missing,
      });
      this.#emit(AUTH_EVENTS.AuthzDenied, {
        realm: this.realm,
        subjectId: session.subjectId,
        sessionId: session.sessionId,
        reason: "missing_permission",
        missingPermissions: result.missing,
        timestamp: this.#clock.now(),
      });
      this.#observe("authorize", "denied", startedAt, "missing_permission", error);
      throw error;
    }
    this.#observe("authorize", "success", startedAt);
  }

  async can<TResource = void>(
    session: AuthSession<TSchema>,
    policy:
      | AuthPolicy<AuthSession<TSchema>, TResource>
      | ((session: AuthSession<TSchema>, resource: TResource) => boolean | Promise<boolean>),
    ...args: TResource extends void ? [resource?: TResource] : [resource: TResource]
  ): Promise<boolean> {
    this.#assertOpen();
    const resource = args[0] as TResource;
    const evaluator = typeof policy === "function" ? policy : policy.evaluate;
    return Boolean(await evaluator(session, resource));
  }

  async authorize<TResource = void>(
    session: AuthSession<TSchema>,
    policy:
      | AuthPolicy<AuthSession<TSchema>, TResource>
      | ((session: AuthSession<TSchema>, resource: TResource) => boolean | Promise<boolean>),
    ...args: TResource extends void ? [resource?: TResource] : [resource: TResource]
  ): Promise<void> {
    this.#assertOpen();
    const startedAt = performance.now();
    const resource = args[0] as TResource;
    const policyName = typeof policy === "function" ? policy.name || "anonymous" : policy.name;
    const evaluator = typeof policy === "function" ? policy : policy.evaluate;
    const allowed = Boolean(await evaluator(session, resource));
    if (!allowed) {
      const error = new AuthForbiddenError("policy_denied", {
        realm: this.realm,
        subjectId: session.subjectId,
        policyName,
      });
      this.#emit(AUTH_EVENTS.AuthzDenied, {
        realm: this.realm,
        subjectId: session.subjectId,
        sessionId: session.sessionId,
        reason: "policy_denied",
        policyName,
        timestamp: this.#clock.now(),
      });
      this.#observe("authorize", "denied", startedAt, "policy_denied", error);
      throw error;
    }
    this.#observe("authorize", "success", startedAt);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsStore && this.#store && typeof this.#store.close === "function") {
      await this.#store.close();
    }
  }

  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #signSessionJwt(
    sessionId: string,
    subjectId: string,
    ttlMs: number,
    device: string | undefined,
    data: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    const cfg = this.#jwt!;
    const hasData = Object.keys(data).length > 0;
    return signJwt(
      {
        realm: this.realm,
        ...(device === undefined ? {} : { dev: device }),
        ...(hasData ? { data } : {}),
      },
      {
        algorithm: cfg.algorithm,
        secret: cfg.signingKey,
        ...(cfg.signingKeyId === undefined ? {} : { kid: cfg.signingKeyId }),
        expiresIn: ttlMs,
        ...(cfg.issuer === undefined ? {} : { issuer: cfg.issuer }),
        ...(cfg.audience === undefined ? {} : { audience: cfg.audience }),
        subject: subjectId,
        jwtId: sessionId,
        clock: this.#clock,
      },
    );
  }

  async #verifyJwtClaims(raw: string) {
    const cfg = this.#jwt!;
    const verified = await verifyJwt<AuthJwtPayload>(raw, {
      algorithms: cfg.algorithms,
      ...(cfg.verifySecret === undefined ? {} : { secret: cfg.verifySecret }),
      ...(cfg.verifyKeys === undefined ? {} : { keys: cfg.verifyKeys }),
      ...(cfg.issuer === undefined ? {} : { issuer: cfg.issuer }),
      ...(cfg.audience === undefined ? {} : { audience: cfg.audience }),
      clockToleranceMs: cfg.clockToleranceMs,
      ...(cfg.maxTokenLength === undefined ? {} : { maxTokenLength: cfg.maxTokenLength }),
      realm: this.realm,
      clock: this.#clock,
    });
    if (verified.payload.realm !== this.realm) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm: this.realm,
        message: `JWT realm mismatch: expected "${this.realm}".`,
      });
    }
    if (typeof verified.payload.sub !== "string" || verified.payload.sub.length === 0) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm: this.realm,
        message: "JWT is missing sub claim.",
      });
    }
    return verified;
  }

  async #verifyStatelessJwt(raw: string): Promise<AuthSession<TSchema>> {
    const { payload } = await this.#verifyJwtClaims(raw);
    const iatMs = typeof payload.iat === "number" ? payload.iat * 1000 : this.#clock.now();
    const expMs = typeof payload.exp === "number" ? payload.exp * 1000 : iatMs + this.#ttlMs;
    const data = isObjectLike(payload.data)
      ? Object.freeze({ ...payload.data })
      : Object.freeze({});
    return Object.freeze({
      sessionId: typeof payload.jti === "string" && payload.jti.length > 0 ? payload.jti : "",
      realm: this.realm,
      subjectId: payload.sub as TSchema["subjectId"],
      ...(typeof payload.dev === "string" ? { device: payload.dev as TSchema["device"] } : {}),
      data: data as Readonly<TSchema["data"]>,
      createdAt: iatMs,
      lastActiveAt: iatMs,
      expiresAt: expMs,
    });
  }

  async #writeRevokedTombstone(
    store: AuthStore,
    record: AuthSessionRecord,
    reason: "kicked" | "replaced",
    now: number,
  ): Promise<void> {
    if (this.#tombstoneTtlMs === 0) {
      await this.#callStore("deleteSession", () =>
        store.deleteSession(this.realm, record.sessionId, record.subjectId),
      );
      return;
    }
    const remainingTtl = Math.max(0, record.expiresAt - now);
    const ttlMs = Math.min(Math.max(remainingTtl, 1), this.#tombstoneTtlMs);
    const tombstone: AuthSessionRecord = Object.freeze({
      ...record,
      status: reason,
      revokedAt: now,
      revokeReason: reason,
    });
    await this.#callStore("setSession", () => store.setSession(tombstone, ttlMs));
  }

  async #safeDeleteSession(store: AuthStore, sessionId: string, subjectId: string): Promise<void> {
    try {
      await store.deleteSession(this.realm, sessionId, subjectId);
    } catch {
      // 过期清理失败不覆盖精确的 expired/inactive 认证结果
    }
  }

  async #callStore<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    const storeName = this.#store?.name ?? "unknown";
    try {
      return await fn();
    } catch (error) {
      const storeErr =
        error instanceof AuthStoreError || error instanceof AuthClosedError
          ? error
          : new AuthStoreError(
              storeName,
              operation,
              `Auth store "${storeName}" failed during ${operation}.`,
              { cause: error },
            );
      this.#emit(AUTH_EVENTS.StoreFailed, {
        realm: this.realm,
        store: storeName,
        operation,
        message: storeErr.message,
        timestamp: this.#clock.now(),
      });
      this.#error(`Auth store "${storeName}" failed during ${operation}.`, storeErr, {
        event: AUTH_EVENTS.StoreFailed,
        realm: this.realm,
        store: storeName,
        operation,
      });
      throw storeErr;
    }
  }

  async #withSubjectLoginLock<T>(subjectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#loginLocks.get(subjectId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.#loginLocks.set(subjectId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#loginLocks.get(subjectId) === tail) {
        this.#loginLocks.delete(subjectId);
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new AuthClosedError(`AuthService("${this.realm}") is closed.`);
  }

  #assertStatefulOperation(operation: string): void {
    if (this.#mode === "jwt") {
      throw new AuthConfigurationError(
        `AuthService.${operation}() requires server-side session storage; use mode: "stateful" or "hybrid-jwt" instead of pure stateless "jwt".`,
      );
    }
  }

  #requireStore(): AuthStore {
    if (!this.#store) {
      throw new AuthConfigurationError(`AuthService("${this.realm}") has no AuthStore configured.`);
    }
    return this.#store;
  }

  #emit(event: string, payload: Record<string, unknown>): void {
    if (!this.#eventBus) return;
    try {
      this.#eventBus.emit(event, Object.freeze(payload));
    } catch {
      // 事件总线监听异常隔离
    }
  }

  #observe(
    operation: AuthOperationKind,
    outcome: AuthObservationOutcome,
    startedAt: number,
    reason?: AuthUnauthenticatedReason | string,
    error?: unknown,
  ): void {
    if (this.#observers.length === 0) return;
    const durationMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
    const observation: AuthObservation = Object.freeze({
      operation,
      outcome,
      realm: this.realm,
      durationMs,
      ...(reason === undefined ? {} : { reason }),
      ...(error === undefined ? {} : { error }),
    });
    for (const observer of this.#observers) {
      try {
        const result = observer.onOperation?.(observation);
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 旁路观测异常隔离
      }
    }
  }

  #warn(message: string, context: Record<string, unknown>): void {
    try {
      this.#logger.warn(message, context);
    } catch {
      // 日志异常隔离
    }
  }

  #error(message: string, error: unknown, context: Record<string, unknown>): void {
    try {
      this.#logger.error(message, error, context);
    } catch {
      // 日志异常隔离
    }
  }
}

Object.defineProperty(AuthService.prototype, TELEMETRY_KIND, {
  value: "auth",
  enumerable: false,
});

Object.defineProperty(AuthService.prototype, TELEMETRY_ATTACH, {
  value(this: AuthService<any>, observer: AuthObserver): void {
    authTelemetryAttachers.get(this)?.(observer);
  },
  enumerable: false,
});

/** 创建独立 `AuthService` 实例的便捷工厂函数（无需 DI 容器也可直接使用）。 */
export function createAuthService<TSchema extends AuthSchema = AuthSchema>(
  options: AuthServiceOptions<TSchema> = {},
): AuthService<TSchema> {
  return new AuthService<TSchema>(options);
}
