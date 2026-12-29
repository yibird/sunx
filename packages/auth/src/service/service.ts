import {
  createLogger,
  packageLogger,
  type Disposable,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import {
  assertDuration,
  assertNonNegativeDuration,
  systemAuthClock,
  type AuthClock,
  type AuthMode,
  type AuthObserver,
  type AuthSchema,
  type AuthSession,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { DEFAULT_AUTH, type AuthDefinition } from "../define-auth.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthUnauthenticatedError,
} from "../errors.ts";
import { AUTH_EVENTS } from "../events.ts";
import { evaluatePermissions, evaluateRoles, type AuthPolicy } from "../rbac.ts";
import { MemoryAuthStore } from "../stores/memory.ts";
import { AuthTelemetry } from "./telemetry.ts";
import { SessionTokens } from "./session-tokens.ts";
import { normalizeJwtConfig, toPublicSession, validateAuthServiceOptions } from "./options.ts";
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
  type AuthServiceOptions,
  type LoginOptions,
  type LoginResult,
  type PermissionCheckOptions,
  type RoleCheckOptions,
  type VerifyDetailedResult,
  type VerifyOptions,
} from "./types.ts";
import { isFunc, isString } from "@sunxjs/core/internal";

const authTelemetryAttachers = new WeakMap<AuthService<any>, (observer: AuthObserver) => void>();

/**
 * `@sunxjs/auth` 核心认证与鉴权服务：
 * - 支持有状态随机令牌、纯无状态 JWT 与混合 JWT 三种模式；
 * - 配置校验位于 `./options.ts`，RBAC 缓存与 singleflight 去重位于 `./rbac-cache.ts`。
 */
export class AuthService<TSchema extends AuthSchema = AuthSchema>
  implements OnModuleDestroy, OnApplicationShutdown, Disposable, AsyncDisposable
{
  readonly #sessions: SessionTokens<TSchema>;

  readonly #auth: AuthDefinition<TSchema>;
  readonly #mode: AuthMode;
  readonly #store: AuthStore | undefined;
  readonly #ownsStore: boolean;
  readonly #ttl: number;
  readonly #activeTimeout: number | undefined;
  readonly #tombstoneTtl: number;

  readonly #rbacCache: AuthRbacCache<TSchema>;
  readonly #clock: AuthClock;
  readonly #telemetry: AuthTelemetry;
  readonly #observers: AuthObserver[];
  readonly #observerSources = new Set<unknown>();
  #closed = false;

  constructor(options: AuthServiceOptions<TSchema> = {}) {
    validateAuthServiceOptions(options);

    this.#auth = (options.auth ?? DEFAULT_AUTH) as AuthDefinition<TSchema>;
    this.#mode = options.mode ?? "stateful";
    this.#clock = options.clock ?? systemAuthClock;
    this.#ttl = options.ttl === undefined ? DEFAULT_TTL_MS : assertDuration(options.ttl, "ttl");
    this.#activeTimeout =
      options.activeTimeout === undefined
        ? undefined
        : assertDuration(options.activeTimeout, "activeTimeout");
    const renewThrottle =
      options.renewThrottle === undefined
        ? DEFAULT_RENEW_THROTTLE_MS
        : assertNonNegativeDuration(options.renewThrottle, "renewThrottle");
    this.#tombstoneTtl =
      options.tombstoneTtl === undefined
        ? DEFAULT_TOMBSTONE_TTL_MS
        : assertNonNegativeDuration(options.tombstoneTtl, "tombstoneTtl");
    const tokenByteLength = options.tokenByteLength ?? DEFAULT_TOKEN_BYTE_LENGTH;
    const tokenPrefix = options.tokenPrefix ?? "";
    const concurrencyPolicy = options.concurrency?.policy ?? "allow";
    const maxSessions = options.concurrency?.maxSessions;

    const jwt =
      this.#mode === "jwt" || this.#mode === "hybrid-jwt"
        ? normalizeJwtConfig(options.jwt)
        : undefined;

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

    const logger = options.logger
      ? packageLogger(options.logger, "auth")
      : createLogger({ level: "silent" });
    this.#observers = [...(options.observers ?? [])];
    this.#telemetry = new AuthTelemetry(
      this.#auth.realm,
      logger,
      options.eventBus,
      this.#observers,
    );
    this.#rbacCache = new AuthRbacCache<TSchema>(
      this.#auth.realm,
      options.resolveRoles,
      options.resolvePermissions,
      options.permissionCache?.cache,
      options.permissionCache?.ttl === undefined
        ? DEFAULT_PERMISSION_CACHE_TTL_MS
        : assertDuration(options.permissionCache.ttl, "permissionCache.ttl"),
      options.permissionCache?.keyPrefix ?? "sunx:auth:authz",
      (msg, ctx) => this.#telemetry.warn(msg, ctx),
    );

    for (const obs of this.#observers) {
      const source = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
      if (source !== undefined) this.#observerSources.add(source);
    }
    authTelemetryAttachers.set(this, (observer: AuthObserver) => {
      if (!observer || typeof observer !== "object" || !isFunc(observer.onOperation)) {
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

    this.#sessions = new SessionTokens<TSchema>({
      mode: this.#mode,
      store: this.#store,
      ttl: this.#ttl,
      activeTimeout: this.#activeTimeout,
      renewThrottle,
      tombstoneTtl: this.#tombstoneTtl,
      tokenByteLength,
      tokenPrefix,
      concurrencyPolicy,
      maxSessions,
      jwt,
      clock: this.#clock,
      telemetry: this.#telemetry,
      realm: this.#auth.realm,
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

  get ttl(): number {
    return this.#ttl;
  }

  get activeTimeout(): number | undefined {
    return this.#activeTimeout;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async login(
    subjectId: TSchema["subjectId"],
    options: LoginOptions<TSchema> = {},
  ): Promise<LoginResult<TSchema>> {
    this.#assertOpen();
    if (!isString(subjectId) || subjectId.trim().length === 0) {
      throw new AuthConfigurationError("subjectId must be a non-empty string.");
    }
    const startedAt = performance.now();
    try {
      const result = await this.#sessions.withSubjectLoginLock(subjectId, () =>
        this.#sessions.loginLocked(subjectId, options),
      );
      this.#telemetry.observe("login", "success", startedAt);
      return result;
    } catch (error) {
      this.#telemetry.observe("login", "error", startedAt, undefined, error);
      throw error;
    }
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
      const result = await this.#sessions.verifyInternal(token, options);
      this.#telemetry.observe("verify", "success", startedAt);
      return result;
    } catch (error) {
      if (error instanceof AuthUnauthenticatedError) {
        this.#telemetry.emit(AUTH_EVENTS.TokenRejected, {
          realm: this.realm,
          reason: error.reason,
          ...(error.sessionId === undefined ? {} : { sessionId: error.sessionId }),
          timestamp: this.#clock.now(),
        });
        this.#telemetry.observe("verify", "denied", startedAt, error.reason, error);
      } else {
        this.#telemetry.observe("verify", "error", startedAt, undefined, error);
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

  async logout(sessionId: string): Promise<boolean> {
    this.#assertOpen();
    this.#assertStatefulOperation("logout");
    const store = this.#sessions.requireStore();
    const startedAt = performance.now();
    try {
      const deleted = await this.#sessions.withSessionLock(sessionId, async () => {
        const existing = await this.#sessions.callStore("getSession", () =>
          store.getSession(this.realm, sessionId),
        );
        const removed = await this.#sessions.callStore("deleteSession", () =>
          store.deleteSession(this.realm, sessionId, existing?.subjectId),
        );
        if (removed) {
          this.#telemetry.emit(AUTH_EVENTS.SessionLoggedOut, {
            realm: this.realm,
            sessionId,
            ...(existing?.subjectId === undefined ? {} : { subjectId: existing.subjectId }),
            ...(existing?.device === undefined ? {} : { device: existing.device }),
            timestamp: this.#clock.now(),
          });
        }
        return removed;
      });
      this.#telemetry.observe("logout", "success", startedAt);
      return deleted;
    } catch (error) {
      this.#telemetry.observe("logout", "error", startedAt, undefined, error);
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
    const store = this.#sessions.requireStore();
    return this.#sessions.withSubjectLoginLock(subjectId, async () => {
      const sessions = await this.#sessions.callStore("listSubjectSessions", () =>
        store.listSubjectSessions(this.realm, subjectId),
      );
      const targets =
        options.device === undefined
          ? sessions
          : sessions.filter((rec) => rec.device === options.device);
      let count = 0;
      const now = this.#clock.now();
      for (const rec of targets) {
        const deleted = await this.#sessions.withSessionLock(rec.sessionId, () =>
          this.#sessions.callStore("deleteSession", () =>
            store.deleteSession(this.realm, rec.sessionId, rec.subjectId),
          ),
        );
        if (deleted) {
          count++;
          this.#telemetry.emit(AUTH_EVENTS.SessionLoggedOut, {
            realm: this.realm,
            sessionId: rec.sessionId,
            subjectId: rec.subjectId,
            ...(rec.device === undefined ? {} : { device: rec.device }),
            timestamp: now,
          });
        }
      }
      return count;
    });
  }

  async kickout(
    subjectId: TSchema["subjectId"],
    options: { readonly device?: TSchema["device"] } = {},
  ): Promise<number> {
    this.#assertOpen();
    this.#assertStatefulOperation("kickout");
    const store = this.#sessions.requireStore();
    const startedAt = performance.now();
    try {
      const kickedCount = await this.#sessions.withSubjectLoginLock(subjectId, async () => {
        const sessions = await this.#sessions.callStore("listSubjectSessions", () =>
          store.listSubjectSessions(this.realm, subjectId),
        );
        const targets =
          options.device === undefined
            ? sessions
            : sessions.filter((rec) => rec.device === options.device);
        const now = this.#clock.now();
        let count = 0;
        for (const rec of targets) {
          const kicked = await this.#sessions.withSessionLock(rec.sessionId, async () => {
            const latest = await this.#sessions.callStore("getSession", () =>
              store.getSession(this.realm, rec.sessionId),
            );
            if (
              !latest ||
              latest.status !== "active" ||
              now >= latest.expiresAt ||
              (latest.activeExpiresAt !== undefined && now >= latest.activeExpiresAt)
            ) {
              return false;
            }
            await this.#sessions.writeRevokedTombstone(store, latest, "kicked", now);
            return true;
          });
          if (kicked) {
            count++;
            this.#telemetry.emit(AUTH_EVENTS.SessionKicked, {
              realm: this.realm,
              sessionId: rec.sessionId,
              subjectId: rec.subjectId,
              ...(rec.device === undefined ? {} : { device: rec.device }),
              timestamp: now,
            });
          }
        }
        return count;
      });
      this.#telemetry.observe("kickout", "success", startedAt);
      return kickedCount;
    } catch (error) {
      this.#telemetry.observe("kickout", "error", startedAt, undefined, error);
      throw error;
    }
  }

  async kickoutSession(sessionId: string): Promise<boolean> {
    this.#assertOpen();
    this.#assertStatefulOperation("kickoutSession");
    const store = this.#sessions.requireStore();
    return this.#sessions.withSessionLock(sessionId, async () => {
      const now = this.#clock.now();
      const existing = await this.#sessions.callStore("getSession", () =>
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
      await this.#sessions.writeRevokedTombstone(store, existing, "kicked", now);
      this.#telemetry.emit(AUTH_EVENTS.SessionKicked, {
        realm: this.realm,
        sessionId: existing.sessionId,
        subjectId: existing.subjectId,
        ...(existing.device === undefined ? {} : { device: existing.device }),
        timestamp: now,
      });
      return true;
    });
  }

  async getSession(sessionId: string): Promise<AuthSession<TSchema> | undefined> {
    this.#assertOpen();
    this.#assertStatefulOperation("getSession");
    const store = this.#sessions.requireStore();
    const record = await this.#sessions.callStore("getSession", () =>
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
    const store = this.#sessions.requireStore();
    const records = await this.#sessions.callStore("listSubjectSessions", () =>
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
    const store = this.#sessions.requireStore();
    return this.#sessions.withSessionLock(sessionId, async () => {
      const now = this.#clock.now();
      const existing = await this.#sessions.callStore("getSession", () =>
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
      const nextData = isFunc(updater)
        ? updater(existing.data as Readonly<TSchema["data"]>)
        : { ...existing.data, ...updater };
      const updated: AuthSessionRecord = Object.freeze({
        ...existing,
        data: Object.freeze({ ...nextData }),
      });
      const remainingPhysicalTtl = Math.max(1, existing.expiresAt - now + this.#tombstoneTtl);
      await this.#sessions.callStore("setSession", () =>
        store.setSession(updated, remainingPhysicalTtl),
      );
      return toPublicSession<TSchema>(updated);
    });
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
      this.#denyAuthorization(session, startedAt, {
        reason: "missing_role",
        missingRoles: result.missing,
      });
    }
    this.#telemetry.observe("authorize", "success", startedAt);
  }

  async #checkPermissions(
    session: AuthSession<TSchema>,
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options: PermissionCheckOptions<TSchema["role"]> = {},
  ) {
    const grantedPermissions = await this.getPermissions(session);
    const firstPass = evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
    });
    if (firstPass.allowed || options.orRole === undefined) return firstPass;
    const grantedRoles = await this.getRoles(session);
    return evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
      grantedRoles,
      orRole: options.orRole,
    });
  }

  async hasPermission(
    session: AuthSession<TSchema>,
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options: PermissionCheckOptions<TSchema["role"]> = {},
  ): Promise<boolean> {
    const result = await this.#checkPermissions(session, permissions, options);
    return result.allowed;
  }

  async requirePermissions(
    session: AuthSession<TSchema>,
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options: PermissionCheckOptions<TSchema["role"]> = {},
  ): Promise<void> {
    const startedAt = performance.now();
    const result = await this.#checkPermissions(session, permissions, options);
    if (!result.allowed) {
      this.#denyAuthorization(session, startedAt, {
        reason: "missing_permission",
        missingPermissions: result.missing,
      });
    }
    this.#telemetry.observe("authorize", "success", startedAt);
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
    const evaluator = isFunc(policy) ? policy : policy.evaluate;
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
    const policyName = isFunc(policy) ? policy.name || "anonymous" : policy.name;
    const evaluator = isFunc(policy) ? policy : policy.evaluate;
    const allowed = Boolean(await evaluator(session, resource));
    if (!allowed) {
      this.#denyAuthorization(session, startedAt, { reason: "policy_denied", policyName });
    }
    this.#telemetry.observe("authorize", "success", startedAt);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsStore && this.#store && isFunc(this.#store.close)) {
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

  #denyAuthorization(
    session: AuthSession<TSchema>,
    startedAt: number,
    denial:
      | { readonly reason: "missing_role"; readonly missingRoles: readonly string[] }
      | { readonly reason: "missing_permission"; readonly missingPermissions: readonly string[] }
      | { readonly reason: "policy_denied"; readonly policyName: string },
  ): never {
    const { reason, ...detail } = denial;
    const identity = { realm: this.realm, subjectId: session.subjectId };
    const error = new AuthForbiddenError(reason, { ...identity, ...detail });
    this.#telemetry.emit(AUTH_EVENTS.AuthzDenied, {
      ...identity,
      sessionId: session.sessionId,
      reason,
      ...detail,
      timestamp: this.#clock.now(),
    });
    this.#telemetry.observe("authorize", "denied", startedAt, reason, error);
    throw error;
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
