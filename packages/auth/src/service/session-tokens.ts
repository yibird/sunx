import { isFunc, isNonEmptyString, isNumber, isRecord, isString } from "@sunxjs/core/internal";
import {
  assertDuration,
  type AuthClock,
  type AuthConcurrencyPolicy,
  type AuthMode,
  type AuthSchema,
  type AuthSession,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { signJwt, verifyJwt } from "../crypto/jwt/index.ts";
import { generateOpaqueToken, sha256Base64Url, timingSafeEqualString } from "../crypto/token.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthStoreError,
  AuthUnauthenticatedError,
} from "../errors.ts";
import { AUTH_EVENTS } from "../events.ts";
import type { AuthTelemetry } from "./telemetry.ts";
import { parseOpaqueToken, toPublicSession } from "./options.ts";
import type {
  AuthJwtPayload,
  LoginOptions,
  LoginResult,
  NormalizedJwtConfig,
  VerifyDetailedResult,
  VerifyOptions,
} from "./types.ts";

interface SessionTokensHost<TSchema extends AuthSchema> {
  readonly mode: AuthMode;
  readonly store: AuthStore | undefined;
  readonly ttl: number;
  readonly activeTimeout: number | undefined;
  readonly renewThrottle: number;
  readonly tombstoneTtl: number;
  readonly tokenByteLength: number;
  readonly tokenPrefix: string;
  readonly concurrencyPolicy: AuthConcurrencyPolicy;
  readonly maxSessions: number | undefined;
  readonly jwt: NormalizedJwtConfig | undefined;
  readonly clock: AuthClock;
  readonly telemetry: AuthTelemetry;
  readonly realm: TSchema["realm"];
}

/** 负责登录并发控制、令牌签发与校验、会话续期和撤销。 */
export class SessionTokens<TSchema extends AuthSchema> {
  constructor(private readonly host: SessionTokensHost<TSchema>) {}

  readonly #loginLocks = new Map<string, Promise<void>>();
  readonly #sessionLocks = new Map<string, Promise<void>>();

  async loginLocked(
    subjectId: TSchema["subjectId"],
    options: LoginOptions<TSchema>,
  ): Promise<LoginResult<TSchema>> {
    const now = this.host.clock.now();
    const ttl = options.ttl === undefined ? this.host.ttl : assertDuration(options.ttl, "ttl");
    const activeTimeout =
      options.activeTimeout === undefined
        ? this.host.activeTimeout
        : assertDuration(options.activeTimeout, "activeTimeout");
    const expiresAt = now + ttl;
    const activeExpiresAt =
      activeTimeout === undefined ? undefined : Math.min(expiresAt, now + activeTimeout);
    const data = Object.freeze({ ...options.data }) as Readonly<TSchema["data"]>;
    const device = options.device;
    const sessionId = Bun.randomUUIDv7();

    if (this.host.mode === "jwt") {
      const token = await this.#signSessionJwt(sessionId, subjectId, ttl, device, data);
      const session: AuthSession<TSchema> = Object.freeze({
        sessionId,
        realm: this.host.realm,
        subjectId,
        ...(device === undefined ? {} : { device }),
        data,
        createdAt: now,
        lastActiveAt: now,
        expiresAt,
      });
      this.host.telemetry.emit(AUTH_EVENTS.SessionLoggedIn, {
        realm: this.host.realm,
        sessionId,
        subjectId,
        ...(device === undefined ? {} : { device }),
        expiresAt,
        replacedSessionIds: Object.freeze([]),
        timestamp: now,
      });
      return Object.freeze({ token, session, replacedSessionIds: Object.freeze([]) });
    }

    const store = this.requireStore();
    const existing = await this.callStore("listSubjectSessions", () =>
      store.listSubjectSessions(this.host.realm, subjectId),
    );

    const toReplace: AuthSessionRecord[] = [];
    const remaining: AuthSessionRecord[] = [];
    for (const rec of existing) {
      if (this.host.concurrencyPolicy === "replace-all") {
        toReplace.push(rec);
      } else if (this.host.concurrencyPolicy === "replace-same-device" && rec.device === device) {
        toReplace.push(rec);
      } else {
        remaining.push(rec);
      }
    }

    if (this.host.maxSessions !== undefined && remaining.length >= this.host.maxSessions) {
      const overflow = remaining.length - this.host.maxSessions + 1;
      for (let i = 0; i < overflow; i++) {
        const victim = remaining[i];
        if (victim) toReplace.push(victim);
      }
    }

    let token: string;
    let tokenHash: string;
    if (this.host.mode === "hybrid-jwt") {
      token = await this.#signSessionJwt(sessionId, subjectId, ttl, device, data);
      tokenHash = sha256Base64Url(token);
    } else {
      const secret = generateOpaqueToken({ byteLength: this.host.tokenByteLength });
      token = `${this.host.tokenPrefix}${sessionId}.${secret}`;
      tokenHash = sha256Base64Url(secret);
    }

    const record: AuthSessionRecord = Object.freeze({
      sessionId,
      realm: this.host.realm,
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

    const physicalTtl = ttl + this.host.tombstoneTtl;
    await this.callStore("setSession", () => store.setSession(record, physicalTtl));

    const replacedSessionIds: string[] = [];
    for (const victim of toReplace) {
      await this.writeRevokedTombstone(store, victim, "replaced", now);
      replacedSessionIds.push(victim.sessionId);
      this.host.telemetry.emit(AUTH_EVENTS.SessionReplaced, {
        realm: this.host.realm,
        sessionId: victim.sessionId,
        subjectId: victim.subjectId,
        ...(victim.device === undefined ? {} : { device: victim.device }),
        replacedBySessionId: sessionId,
        timestamp: now,
      });
    }

    const session = toPublicSession<TSchema>(record);
    const frozenReplaced = Object.freeze(replacedSessionIds);
    this.host.telemetry.emit(AUTH_EVENTS.SessionLoggedIn, {
      realm: this.host.realm,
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

  async verifyInternal(
    token: string,
    options: VerifyOptions,
  ): Promise<VerifyDetailedResult<TSchema>> {
    if (!isString(token) || token.trim().length === 0) {
      throw new AuthUnauthenticatedError("not_logged_in", { realm: this.host.realm });
    }
    const raw = token.trim();

    if (this.host.mode === "jwt") {
      const session = await this.#verifyStatelessJwt(raw);
      return Object.freeze({ session, renewed: false });
    }

    const store = this.requireStore();
    const now = this.host.clock.now();
    let sessionId: string;
    let presentedHash: string;

    if (this.host.mode === "hybrid-jwt") {
      const verified = await this.#verifyJwtClaims(raw);
      if (!isString(verified.payload.jti) || verified.payload.jti.length === 0) {
        throw new AuthUnauthenticatedError("invalid_token", {
          realm: this.host.realm,
          message: "Hybrid JWT is missing jti claim.",
        });
      }
      sessionId = verified.payload.jti;
      presentedHash = sha256Base64Url(raw);
    } else {
      const parsed = parseOpaqueToken(raw, this.host.tokenPrefix);
      if (!parsed) throw new AuthUnauthenticatedError("invalid_token", { realm: this.host.realm });
      sessionId = parsed.sessionId;
      presentedHash = sha256Base64Url(parsed.secret);
    }

    const record = await this.callStore("getSession", () =>
      store.getSession(this.host.realm, sessionId),
    );
    if (!record) throw new AuthUnauthenticatedError("invalid_token", { realm: this.host.realm });

    // 先以常量时间比对 tokenHash，防止攻击者枚举 sessionId 探测墓碑状态。
    if (!timingSafeEqualString(record.tokenHash, presentedHash)) {
      throw new AuthUnauthenticatedError("invalid_token", { realm: this.host.realm });
    }

    if (record.status === "kicked") {
      throw new AuthUnauthenticatedError("kicked", { realm: this.host.realm, sessionId });
    }
    if (record.status === "replaced") {
      throw new AuthUnauthenticatedError("replaced", { realm: this.host.realm, sessionId });
    }
    if (now >= record.expiresAt) {
      if (this.host.tombstoneTtl === 0) {
        await this.#safeDeleteSession(store, record.sessionId, record.subjectId);
      }
      throw new AuthUnauthenticatedError("expired", { realm: this.host.realm, sessionId });
    }
    if (record.activeExpiresAt !== undefined && now >= record.activeExpiresAt) {
      if (this.host.tombstoneTtl === 0) {
        await this.#safeDeleteSession(store, record.sessionId, record.subjectId);
      }
      throw new AuthUnauthenticatedError("inactive", { realm: this.host.realm, sessionId });
    }

    const shouldRenew = options.renew !== false && record.activeExpiresAt !== undefined;
    if (shouldRenew) {
      const activeWindow =
        this.host.activeTimeout ?? Math.max(1, record.activeExpiresAt! - record.lastActiveAt);
      const effectiveThrottle = Math.min(this.host.renewThrottle, Math.floor(activeWindow / 3));
      if (now - record.lastActiveAt >= effectiveThrottle) {
        const nextActiveExpiresAt = Math.min(record.expiresAt, now + activeWindow);
        const updatedRecord: AuthSessionRecord = Object.freeze({
          ...record,
          lastActiveAt: now,
          activeExpiresAt: nextActiveExpiresAt,
        });
        const remainingPhysicalTtl = Math.max(1, record.expiresAt - now + this.host.tombstoneTtl);
        if (isFunc(store.touchSession)) {
          const touched = await this.callStore("touchSession", () =>
            store.touchSession!(
              this.host.realm,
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
            const latest = await this.callStore("getSession", () =>
              store.getSession(this.host.realm, record.sessionId),
            );
            if (latest && timingSafeEqualString(latest.tokenHash, presentedHash)) {
              if (latest.status === "kicked") {
                throw new AuthUnauthenticatedError("kicked", { realm: this.host.realm, sessionId });
              }
              if (latest.status === "replaced") {
                throw new AuthUnauthenticatedError("replaced", {
                  realm: this.host.realm,
                  sessionId,
                });
              }
            }
            throw new AuthUnauthenticatedError("expired", { realm: this.host.realm, sessionId });
          }
        } else {
          await this.callStore("setSession", () =>
            store.setSession(updatedRecord, remainingPhysicalTtl),
          );
        }
        this.host.telemetry.emit(AUTH_EVENTS.SessionRenewed, {
          realm: this.host.realm,
          sessionId: updatedRecord.sessionId,
          subjectId: updatedRecord.subjectId,
          ...(updatedRecord.device === undefined ? {} : { device: updatedRecord.device }),
          lastActiveAt: now,
          activeExpiresAt: nextActiveExpiresAt,
          timestamp: now,
        });
        this.host.telemetry.observe("renew", "success", performance.now());
        return Object.freeze({ session: toPublicSession<TSchema>(updatedRecord), renewed: true });
      }
    }

    return Object.freeze({ session: toPublicSession<TSchema>(record), renewed: false });
  }

  async #signSessionJwt(
    sessionId: string,
    subjectId: string,
    ttl: number,
    device: string | undefined,
    data: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    const cfg = this.host.jwt!;
    const hasData = Object.keys(data).length > 0;
    return signJwt(
      {
        realm: this.host.realm,
        ...(device === undefined ? {} : { dev: device }),
        ...(hasData ? { data } : {}),
      },
      {
        algorithm: cfg.algorithm,
        secret: cfg.signingKey,
        ...(cfg.signingKeyId === undefined ? {} : { kid: cfg.signingKeyId }),
        expiresIn: ttl,
        ...(cfg.issuer === undefined ? {} : { issuer: cfg.issuer }),
        ...(cfg.audience === undefined ? {} : { audience: cfg.audience }),
        subject: subjectId,
        jwtId: sessionId,
        clock: this.host.clock,
      },
    );
  }

  async #verifyJwtClaims(raw: string) {
    const cfg = this.host.jwt!;
    const verified = await verifyJwt<AuthJwtPayload>(raw, {
      algorithms: cfg.algorithms,
      ...(cfg.verifySecret === undefined ? {} : { secret: cfg.verifySecret }),
      ...(cfg.verifyKeys === undefined ? {} : { keys: cfg.verifyKeys }),
      ...(cfg.issuer === undefined ? {} : { issuer: cfg.issuer }),
      ...(cfg.audience === undefined ? {} : { audience: cfg.audience }),
      clockTolerance: cfg.clockTolerance,
      ...(cfg.maxTokenLength === undefined ? {} : { maxTokenLength: cfg.maxTokenLength }),
      realm: this.host.realm,
      clock: this.host.clock,
    });
    if (verified.payload.realm !== this.host.realm) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm: this.host.realm,
        message: `JWT realm mismatch: expected "${this.host.realm}".`,
      });
    }
    if (!isString(verified.payload.sub) || verified.payload.sub.length === 0) {
      throw new AuthUnauthenticatedError("invalid_token", {
        realm: this.host.realm,
        message: "JWT is missing sub claim.",
      });
    }
    return verified;
  }

  async #verifyStatelessJwt(raw: string): Promise<AuthSession<TSchema>> {
    const { payload } = await this.#verifyJwtClaims(raw);
    const iat = isNumber(payload.iat) ? payload.iat * 1000 : this.host.clock.now();
    const exp = isNumber(payload.exp) ? payload.exp * 1000 : iat + this.host.ttl;
    const data = isRecord(payload.data) ? Object.freeze({ ...payload.data }) : Object.freeze({});
    return Object.freeze({
      sessionId: isNonEmptyString(payload.jti) ? payload.jti : "",
      realm: this.host.realm,
      subjectId: payload.sub as TSchema["subjectId"],
      ...(isString(payload.dev) ? { device: payload.dev as TSchema["device"] } : {}),
      data: data as Readonly<TSchema["data"]>,
      createdAt: iat,
      lastActiveAt: iat,
      expiresAt: exp,
    });
  }

  async writeRevokedTombstone(
    store: AuthStore,
    record: AuthSessionRecord,
    reason: "kicked" | "replaced",
    now: number,
  ): Promise<void> {
    if (this.host.tombstoneTtl === 0) {
      await this.callStore("deleteSession", () =>
        store.deleteSession(this.host.realm, record.sessionId, record.subjectId),
      );
      return;
    }
    const remainingTtl = Math.max(0, record.expiresAt - now);
    const ttl = Math.min(Math.max(remainingTtl, 1), this.host.tombstoneTtl);
    const tombstone: AuthSessionRecord = Object.freeze({
      ...record,
      status: reason,
      revokedAt: now,
      revokeReason: reason,
    });
    await this.callStore("setSession", () => store.setSession(tombstone, ttl));
  }

  async #safeDeleteSession(store: AuthStore, sessionId: string, subjectId: string): Promise<void> {
    try {
      await store.deleteSession(this.host.realm, sessionId, subjectId);
    } catch {
      // 过期清理失败不覆盖精确的 expired/inactive 认证结果
    }
  }

  async callStore<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    const storeName = this.host.store?.name ?? "unknown";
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
      this.host.telemetry.emit(AUTH_EVENTS.StoreFailed, {
        realm: this.host.realm,
        store: storeName,
        operation,
        message: storeErr.message,
        timestamp: this.host.clock.now(),
      });
      this.host.telemetry.error(`Auth store "${storeName}" failed during ${operation}.`, storeErr, {
        event: AUTH_EVENTS.StoreFailed,
        realm: this.host.realm,
        store: storeName,
        operation,
      });
      throw storeErr;
    }
  }

  async withSubjectLoginLock<T>(subjectId: string, fn: () => Promise<T>): Promise<T> {
    return this.#withKeyLock(this.#loginLocks, subjectId, fn);
  }

  async withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    return this.#withKeyLock(this.#sessionLocks, sessionId, fn);
  }

  async #withKeyLock<T>(
    locks: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) {
        locks.delete(key);
      }
    }
  }

  requireStore(): AuthStore {
    if (!this.host.store) {
      throw new AuthConfigurationError(
        `AuthService("${this.host.realm}") has no AuthStore configured.`,
      );
    }
    return this.host.store;
  }
}
