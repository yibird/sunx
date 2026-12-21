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
  type AuthCacheLike,
  type AuthClock,
  type AuthConcurrencyOptions,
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
} from "./contracts.ts";
import {
  signJwt,
  verifyJwt,
  type JwtAlgorithm,
  type JwtClaims,
  type JwtKeyRing,
  type JwtSecret,
} from "./crypto/jwt.ts";
import { generateOpaqueToken, sha256Base64Url, timingSafeEqualString } from "./crypto/token.ts";
import { DEFAULT_AUTH, type AuthDefinition } from "./define-auth.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
  type AuthUnauthenticatedReason,
} from "./errors.ts";
import { AUTH_EVENTS } from "./events.ts";
import { evaluatePermissions, evaluateRoles, type AuthCheckMode, type AuthPolicy } from "./rbac.ts";
import { MemoryAuthStore } from "./stores/memory.ts";

const DEFAULT_TTL_MS = 7 * 86_400_000; // 7d
const DEFAULT_RENEW_THROTTLE_MS = 60_000; // 1m
const DEFAULT_TOMBSTONE_TTL_MS = 86_400_000; // 24h
const DEFAULT_PERMISSION_CACHE_TTL_MS = 300_000; // 5m
const DEFAULT_TOKEN_BYTE_LENGTH = 32;

export interface AuthJwtModeOptions {
  /** 签发/验签算法，默认 `"HS256"`。 */
  readonly algorithm?: JwtAlgorithm;
  /** 允许验签的算法白名单，默认仅包含 `[algorithm]`。 */
  readonly algorithms?: readonly JwtAlgorithm[];
  /** 单密钥或密钥轮换数组（数组首项用于签发，全量用于验签）。 */
  readonly secret?: JwtSecret | readonly (string | Uint8Array)[];
  /** 按 `kid` 索引的密钥环。 */
  readonly keys?: JwtKeyRing;
  /** 使用 `keys` 签发时选用的 `kid`（若 `keys` 仅有单个键则自动推断）。 */
  readonly signingKeyId?: string;
  readonly issuer?: string;
  readonly audience?: string | readonly string[];
  readonly clockToleranceMs?: number;
  readonly maxTokenLength?: number;
}

export interface AuthPermissionCacheOptions {
  /** 兼容 `@sunxjs/cache` `Cache` / `ScopedCache` 的缓存实例。 */
  readonly cache: AuthCacheLike;
  /** 权限/角色缓存 TTL（毫秒），默认 `300_000`（5 分钟）。 */
  readonly ttl?: number;
  /** 缓存键前缀，默认 `"sunx:auth:authz"`。 */
  readonly keyPrefix?: string;
}

export type GrantedPermissionValue<TPermission extends string> =
  TPermission | "*" | `${string}:*` | (string & {});

export interface AuthServiceOptions<TSchema extends AuthSchema = AuthSchema> {
  /** 绑定的强类型账号体系定义（默认 `DEFAULT_AUTH`，`realm = "default"`）。 */
  readonly auth?: AuthDefinition<TSchema>;
  /** 认证令牌模式：`"stateful"`（默认）、`"jwt"` 或 `"hybrid-jwt"`。 */
  readonly mode?: AuthMode;
  /** 自定义会话存储（默认创建进程内 `MemoryAuthStore`）。 */
  readonly store?: AuthStore;
  /** 是否在 `AuthService.close()` 时关闭 `store`；外部传入默认 `false`，内部默认创建恒为 `true`。 */
  readonly ownsStore?: boolean;
  /** 会话绝对过期时长（毫秒），默认 `604_800_000`（7 天）。 */
  readonly ttl?: number;
  /** 空闲滑动超时时长（毫秒，如 `1_800_000` 即 30 分钟）；超过该时长无请求访问将返回 `"inactive"`。 */
  readonly activeTimeout?: number;
  /** 滑动续期节流窗口（毫秒），默认 `60_000`（1 分钟，自动不超过 `activeTimeout / 3`）；设为 `0` 则每次校验均续期。 */
  readonly renewThrottle?: number;
  /**
   * 踢出/顶出/过期墓碑保留时长（毫秒），默认 `86_400_000`（24 小时，设为 `0` 关闭墓碑直接删除）。
   * 保留墓碑可使原客户端准确收到 `"kicked"` / `"replaced"` / `"expired"` 语义。
   */
  readonly tombstoneTtl?: number;
  /** 有状态令牌随机密钥字节数，默认 `32`（256 bit）。 */
  readonly tokenByteLength?: number;
  /** 有状态令牌可选前缀（如 `"sxa_"`，不可含空白或 `.`）。 */
  readonly tokenPrefix?: string;
  /** 多端并发登录与最大会话数治理策略。 */
  readonly concurrency?: AuthConcurrencyOptions;
  /** `"jwt"` 与 `"hybrid-jwt"` 模式必需的 JWT 签发与验签配置。 */
  readonly jwt?: AuthJwtModeOptions;
  /** 动态角色解析器（解耦持久化层）。 */
  readonly resolveRoles?: (
    subjectId: TSchema["subjectId"],
    session: AuthSession<TSchema>,
  ) => readonly TSchema["role"][] | Promise<readonly TSchema["role"][]>;
  /** 动态权限解析器（解耦持久化层，允许返回通配符如 `"order:*"` 或 `"*"`）。 */
  readonly resolvePermissions?: (
    subjectId: TSchema["subjectId"],
    session: AuthSession<TSchema>,
  ) =>
    | readonly GrantedPermissionValue<TSchema["permission"]>[]
    | Promise<readonly GrantedPermissionValue<TSchema["permission"]>[]>;
  /** 可选角色与权限缓存（可直接传入 `@sunxjs/cache` 实例）。 */
  readonly permissionCache?: AuthPermissionCacheOptions;
  readonly clock?: AuthClock;
  readonly logger?: Logger;
  readonly eventBus?: EventBus;
  readonly observers?: readonly AuthObserver[];
}

const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
const authTelemetryAttachers = new WeakMap<AuthService<any>, (observer: AuthObserver) => void>();

export interface LoginOptions<TSchema extends AuthSchema = AuthSchema> {
  readonly device?: TSchema["device"];
  readonly data?: TSchema["data"];
  /** 覆盖本次登录的会话绝对过期时长（毫秒）。 */
  readonly ttl?: number;
  /** 覆盖本次登录的空闲滑动超时时长（毫秒）。 */
  readonly activeTimeout?: number;
}

export interface LoginResult<TSchema extends AuthSchema = AuthSchema> {
  readonly token: string;
  readonly session: AuthSession<TSchema>;
  readonly replacedSessionIds: readonly string[];
}

export interface VerifyOptions {
  /** 是否触发空闲超时滑动续期，默认 `true`。 */
  readonly renew?: boolean;
}

export interface VerifyDetailedResult<TSchema extends AuthSchema = AuthSchema> {
  readonly session: AuthSession<TSchema>;
  readonly renewed: boolean;
}

export type AuthenticateResult<TSchema extends AuthSchema = AuthSchema> =
  | {
      readonly ok: true;
      readonly session: AuthSession<TSchema>;
      readonly renewed: boolean;
    }
  | {
      readonly ok: false;
      readonly error: AuthUnauthenticatedError;
    };

export interface RoleCheckOptions {
  readonly mode?: AuthCheckMode;
}

export interface PermissionCheckOptions<TRole extends string = string> {
  readonly mode?: AuthCheckMode;
  readonly orRole?: TRole | readonly TRole[];
}

interface NormalizedJwtConfig {
  readonly algorithm: JwtAlgorithm;
  readonly algorithms: readonly JwtAlgorithm[];
  readonly signingKey: JwtSecret;
  readonly signingKeyId?: string;
  readonly verifySecret?: JwtSecret | readonly (string | Uint8Array)[];
  readonly verifyKeys?: JwtKeyRing;
  readonly issuer?: string;
  readonly audience?: string | readonly string[];
  readonly clockToleranceMs: number;
  readonly maxTokenLength?: number;
}

interface AuthJwtPayload extends JwtClaims {
  readonly realm?: string;
  readonly dev?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPublicSession<TSchema extends AuthSchema>(
  record: AuthSessionRecord,
): AuthSession<TSchema> {
  return Object.freeze({
    sessionId: record.sessionId,
    realm: record.realm as TSchema["realm"],
    subjectId: record.subjectId as TSchema["subjectId"],
    ...(record.device === undefined ? {} : { device: record.device as TSchema["device"] }),
    data: Object.freeze({ ...record.data }) as Readonly<TSchema["data"]>,
    createdAt: record.createdAt,
    lastActiveAt: record.lastActiveAt,
    expiresAt: record.expiresAt,
    ...(record.activeExpiresAt === undefined ? {} : { activeExpiresAt: record.activeExpiresAt }),
  });
}

function normalizeJwtConfig(jwt: AuthJwtModeOptions | undefined): NormalizedJwtConfig {
  if (!jwt || typeof jwt !== "object" || Array.isArray(jwt)) {
    throw new AuthConfigurationError(
      'JWT configuration ("jwt") is required for jwt/hybrid-jwt mode.',
    );
  }
  const algorithm: JwtAlgorithm = jwt.algorithm ?? "HS256";
  const algorithms: readonly JwtAlgorithm[] =
    jwt.algorithms !== undefined && jwt.algorithms.length > 0 ? [...jwt.algorithms] : [algorithm];

  let signingKey: JwtSecret | undefined;
  let signingKeyId = jwt.signingKeyId;

  if (jwt.keys !== undefined) {
    const entries = Object.entries(jwt.keys);
    if (entries.length === 0) {
      throw new AuthConfigurationError("jwt.keys must not be empty.");
    }
    if (signingKeyId !== undefined) {
      signingKey = jwt.keys[signingKeyId];
      if (signingKey === undefined) {
        throw new AuthConfigurationError(
          `jwt.signingKeyId "${signingKeyId}" does not exist in jwt.keys.`,
        );
      }
    } else if (jwt.secret === undefined) {
      if (entries.length === 1) {
        signingKeyId = entries[0]![0];
        signingKey = entries[0]![1];
      } else {
        throw new AuthConfigurationError(
          "jwt.signingKeyId is required when jwt.keys has multiple entries without jwt.secret.",
        );
      }
    }
  }

  if (signingKey === undefined && jwt.secret !== undefined) {
    if (Array.isArray(jwt.secret)) {
      if (jwt.secret.length === 0) {
        throw new AuthConfigurationError("jwt.secret array must not be empty.");
      }
      signingKey = jwt.secret[0];
    } else {
      signingKey = jwt.secret as JwtSecret;
    }
  }

  if (signingKey === undefined) {
    throw new AuthConfigurationError("jwt requires either secret or keys.");
  }

  return {
    algorithm,
    algorithms,
    signingKey,
    ...(signingKeyId === undefined ? {} : { signingKeyId }),
    ...(jwt.secret === undefined ? {} : { verifySecret: jwt.secret }),
    ...(jwt.keys === undefined ? {} : { verifyKeys: jwt.keys }),
    ...(jwt.issuer === undefined ? {} : { issuer: jwt.issuer }),
    ...(jwt.audience === undefined ? {} : { audience: jwt.audience }),
    clockToleranceMs: jwt.clockToleranceMs ?? 0,
    ...(jwt.maxTokenLength === undefined ? {} : { maxTokenLength: jwt.maxTokenLength }),
  };
}

/** 校验 `AuthService` 配置合法性，供 `AuthService` 构造与 `AuthModule.forRoot` 快速失败复用。 */
export function validateAuthServiceOptions(options: unknown): void {
  if (options === undefined) return;
  if (!isObjectLike(options)) {
    throw new AuthConfigurationError("AuthService options must be an object.");
  }
  const mode = options.mode ?? "stateful";
  if (mode !== "stateful" && mode !== "jwt" && mode !== "hybrid-jwt") {
    throw new AuthConfigurationError('Auth mode must be "stateful", "jwt", or "hybrid-jwt".');
  }
  if (options.ttl !== undefined) {
    assertDurationMs(options.ttl, "ttl");
  }
  if (options.activeTimeout !== undefined) {
    assertDurationMs(options.activeTimeout, "activeTimeout");
  }
  if (options.renewThrottle !== undefined) {
    assertNonNegativeDurationMs(options.renewThrottle, "renewThrottle");
  }
  if (options.tombstoneTtl !== undefined) {
    assertNonNegativeDurationMs(options.tombstoneTtl, "tombstoneTtl");
  }
  if (
    options.tokenByteLength !== undefined &&
    (typeof options.tokenByteLength !== "number" ||
      !Number.isInteger(options.tokenByteLength) ||
      options.tokenByteLength < 16 ||
      options.tokenByteLength > 256)
  ) {
    throw new AuthConfigurationError("tokenByteLength must be an integer between 16 and 256.");
  }
  if (
    options.tokenPrefix !== undefined &&
    (typeof options.tokenPrefix !== "string" || /[\s.]/.test(options.tokenPrefix))
  ) {
    throw new AuthConfigurationError(
      'tokenPrefix must be a string without whitespace or "." characters.',
    );
  }
  if (options.concurrency !== undefined) {
    if (!isObjectLike(options.concurrency)) {
      throw new AuthConfigurationError("concurrency must be an object.");
    }
    const policy = options.concurrency.policy;
    if (
      policy !== undefined &&
      policy !== "allow" &&
      policy !== "replace-same-device" &&
      policy !== "replace-all"
    ) {
      throw new AuthConfigurationError(
        'concurrency.policy must be "allow", "replace-same-device", or "replace-all".',
      );
    }
    const maxSessions = options.concurrency.maxSessions;
    if (
      maxSessions !== undefined &&
      (typeof maxSessions !== "number" || !Number.isInteger(maxSessions) || maxSessions < 1)
    ) {
      throw new AuthConfigurationError("concurrency.maxSessions must be a positive integer.");
    }
  }
  if (mode === "jwt" || mode === "hybrid-jwt") {
    normalizeJwtConfig(options.jwt as AuthJwtModeOptions | undefined);
  }
  if (options.permissionCache !== undefined) {
    if (!isObjectLike(options.permissionCache) || !isObjectLike(options.permissionCache.cache)) {
      throw new AuthConfigurationError("permissionCache must provide a valid cache instance.");
    }
    if (options.permissionCache.ttl !== undefined) {
      assertDurationMs(options.permissionCache.ttl, "permissionCache.ttl");
    }
  }
}

/**
 * `@sunxjs/auth` 核心认证与鉴权服务：
 * - 统一覆盖有状态随机令牌、纯无状态 JWT 与混合 JWT 三种模式；
 * - 内置双超时（绝对 TTL + 空闲滑动续期）、多端互斥/顶人下线、强制踢人、明确 401 下线原因；
 * - 集成通配符 RBAC、`orRole` 跨角色兜底、可选 `@sunxjs/cache` 权限缓存与资源级 Policy；
 * - 全链路通过 `@sunxjs/core` DI、EventBus 与 Logger 协作，无全局可变单例。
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
  readonly #resolveRoles: AuthServiceOptions<TSchema>["resolveRoles"];
  readonly #resolvePermissions: AuthServiceOptions<TSchema>["resolvePermissions"];
  readonly #permCache: AuthCacheLike | undefined;
  readonly #permCacheTtlMs: number;
  readonly #permCachePrefix: string;
  readonly #clock: AuthClock;
  readonly #logger: Logger;
  readonly #eventBus: EventBus | undefined;
  readonly #observers: AuthObserver[];
  readonly #observerSources = new Set<unknown>();
  readonly #loginLocks = new Map<string, Promise<void>>();
  readonly #inflightRoles = new Map<string, Promise<readonly TSchema["role"][]>>();
  readonly #inflightPermissions = new Map<string, Promise<readonly string[]>>();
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

    this.#resolveRoles = options.resolveRoles;
    this.#resolvePermissions = options.resolvePermissions;
    this.#permCache = options.permissionCache?.cache;
    this.#permCacheTtlMs =
      options.permissionCache?.ttl === undefined
        ? DEFAULT_PERMISSION_CACHE_TTL_MS
        : assertDurationMs(options.permissionCache.ttl, "permissionCache.ttl");
    this.#permCachePrefix = options.permissionCache?.keyPrefix ?? "sunx:auth:authz";

    this.#logger = options.logger
      ? packageLogger(options.logger, "auth")
      : createLogger({ level: "silent" });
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

  /** 为主体签发新会话与令牌；在有状态 / 混合 JWT 模式下自动执行并发互斥与超限淘汰策略。 */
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

    // 纯无状态 JWT 模式：零存储读写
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
      return Object.freeze({
        token,
        session,
        replacedSessionIds: Object.freeze([]),
      });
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

    return Object.freeze({
      token,
      session,
      replacedSessionIds: frozenReplaced,
    });
  }

  /** 校验令牌并返回当前不可变会话；失败抛出携带精确 `reason` 的 `AuthUnauthenticatedError`。 */
  async verify(token: string, options: VerifyOptions = {}): Promise<AuthSession<TSchema>> {
    const detailed = await this.verifyDetailed(token, options);
    return detailed.session;
  }

  /** 校验令牌并返回 `{ session, renewed }`，便于 HTTP 适配器在滑动续期时同步刷新 Cookie。 */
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

  /** 非抛错形式校验令牌（适合自定义条件分支与登录态检测）。 */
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
      const parsed = this.#parseOpaqueToken(raw);
      if (!parsed) {
        throw new AuthUnauthenticatedError("invalid_token", { realm: this.realm });
      }
      sessionId = parsed.sessionId;
      presentedHash = sha256Base64Url(parsed.secret);
    }

    const record = await this.#callStore("getSession", () =>
      store.getSession(this.realm, sessionId),
    );
    if (!record) {
      throw new AuthUnauthenticatedError("invalid_token", { realm: this.realm });
    }

    // 必须先以常量时间比对 tokenHash，防止攻击者枚举 sessionId 探测墓碑状态。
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
        return Object.freeze({
          session: toPublicSession<TSchema>(updatedRecord),
          renewed: true,
        });
      }
    }

    return Object.freeze({
      session: toPublicSession<TSchema>(record),
      renewed: false,
    });
  }

  /** 按 `sessionId` 主动注销单个会话（正常登出，不写踢出墓碑）。 */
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

  /** 根据令牌主动注销对应会话（无效或已过期令牌安全返回 `false`）。 */
  async logoutByToken(token: string): Promise<boolean> {
    this.#assertOpen();
    if (this.#mode === "jwt") return false;
    const auth = await this.authenticate(token, { renew: false });
    if (!auth.ok) return false;
    return this.logout(auth.session.sessionId);
  }

  /** 注销指定主体的全部（或特定设备的）活跃会话，返回注销条数。 */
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

  /**
   * 强制踢出指定主体（或指定设备）的活跃会话：
   * 被踢端下次请求会收到精确的 `AuthUnauthenticatedError("kicked")`。
   */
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

  /** 强制踢出单个指定 `sessionId`，返回该会话踢出前是否处于活跃状态。 */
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

  /** 读取单个活跃会话；不存在、已过期或已撤销返回 `undefined`。 */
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

  /** 查询主体在当前 realm 下的全部在线活跃会话列表（按登录时间升序）。 */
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

  /** 原地更新在线会话的自定义 `data` 载荷并保持原有剩余 TTL。 */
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

  /** 解析主体角色列表（如已配置 `permissionCache` 则自动命中缓存，并发请求自动 singleflight 去重）。 */
  async getRoles(session: AuthSession<TSchema>): Promise<readonly TSchema["role"][]> {
    this.#assertOpen();
    if (!this.#resolveRoles) return Object.freeze([]);
    const cacheKey = `${this.#permCachePrefix}:${this.realm}:roles:${session.subjectId}`;
    const inflight = this.#inflightRoles.get(cacheKey);
    if (inflight) return inflight;

    const task = (async () => {
      if (this.#permCache) {
        try {
          const cached = await this.#permCache.get<readonly TSchema["role"][]>(cacheKey);
          if (Array.isArray(cached)) return Object.freeze([...cached]);
        } catch (cause) {
          this.#warn("Auth permissionCache get roles failed; falling back to resolver.", {
            event: "auth.permissionCache.readFailed",
            realm: this.realm,
            subjectId: session.subjectId,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      const resolved = Object.freeze([...(await this.#resolveRoles!(session.subjectId, session))]);
      if (this.#permCache) {
        try {
          await this.#permCache.set(cacheKey, [...resolved], { ttl: this.#permCacheTtlMs });
        } catch (cause) {
          this.#warn("Auth permissionCache set roles failed.", {
            event: "auth.permissionCache.writeFailed",
            realm: this.realm,
            subjectId: session.subjectId,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      return resolved;
    })();
    this.#inflightRoles.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (this.#inflightRoles.get(cacheKey) === task) {
        this.#inflightRoles.delete(cacheKey);
      }
    }
  }

  /** 解析主体权限列表（如已配置 `permissionCache` 则自动命中缓存，并发请求自动 singleflight 去重）。 */
  async getPermissions(session: AuthSession<TSchema>): Promise<readonly string[]> {
    this.#assertOpen();
    if (!this.#resolvePermissions) return Object.freeze([]);
    const cacheKey = `${this.#permCachePrefix}:${this.realm}:perms:${session.subjectId}`;
    const inflight = this.#inflightPermissions.get(cacheKey);
    if (inflight) return inflight;

    const task = (async () => {
      if (this.#permCache) {
        try {
          const cached = await this.#permCache.get<readonly string[]>(cacheKey);
          if (Array.isArray(cached)) return Object.freeze([...cached]);
        } catch (cause) {
          this.#warn("Auth permissionCache get permissions failed; falling back to resolver.", {
            event: "auth.permissionCache.readFailed",
            realm: this.realm,
            subjectId: session.subjectId,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      const resolved = Object.freeze([
        ...(await this.#resolvePermissions!(session.subjectId, session)),
      ]);
      if (this.#permCache) {
        try {
          await this.#permCache.set(cacheKey, [...resolved], { ttl: this.#permCacheTtlMs });
        } catch (cause) {
          this.#warn("Auth permissionCache set permissions failed.", {
            event: "auth.permissionCache.writeFailed",
            realm: this.realm,
            subjectId: session.subjectId,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      return resolved;
    })();
    this.#inflightPermissions.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (this.#inflightPermissions.get(cacheKey) === task) {
        this.#inflightPermissions.delete(cacheKey);
      }
    }
  }

  /** 主动失效指定主体的角色与权限缓存（在后台变更用户角色或权限后调用）。 */
  async invalidateAuthorizationCache(subjectId: TSchema["subjectId"]): Promise<void> {
    this.#assertOpen();
    if (!this.#permCache) return;
    const rolesKey = `${this.#permCachePrefix}:${this.realm}:roles:${subjectId}`;
    const permsKey = `${this.#permCachePrefix}:${this.realm}:perms:${subjectId}`;
    await Promise.all([this.#permCache.del(rolesKey), this.#permCache.del(permsKey)]);
  }

  /** 判断会话主体是否满足指定角色要求。 */
  async hasRole(
    session: AuthSession<TSchema>,
    roles: TSchema["role"] | readonly TSchema["role"][],
    options: RoleCheckOptions = {},
  ): Promise<boolean> {
    const granted = await this.getRoles(session);
    return evaluateRoles(granted, roles, options.mode ?? "all").allowed;
  }

  /** 断言会话主体满足指定角色要求；不满足抛出 `AuthForbiddenError("missing_role")`。 */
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

  /** 判断会话主体是否满足指定权限要求（支持通配符与 `orRole` 跨角色兜底）。 */
  async hasPermission(
    session: AuthSession<TSchema>,
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options: PermissionCheckOptions<TSchema["role"]> = {},
  ): Promise<boolean> {
    const grantedPermissions = await this.getPermissions(session);
    const firstPass = evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
    });
    if (firstPass.allowed || options.orRole === undefined) {
      return firstPass.allowed;
    }
    const grantedRoles = await this.getRoles(session);
    return evaluatePermissions(grantedPermissions, permissions, {
      mode: options.mode ?? "all",
      grantedRoles,
      orRole: options.orRole,
    }).allowed;
  }

  /** 断言会话主体满足指定权限要求；不满足抛出 `AuthForbiddenError("missing_permission")`。 */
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

  /** 执行资源级 Policy 判断（返回布尔值，不抛 403）。 */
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

  /** 断言资源级 Policy 放行；拒绝时抛出 `AuthForbiddenError("policy_denied")`。 */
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

  #parseOpaqueToken(
    raw: string,
  ): { readonly sessionId: string; readonly secret: string } | undefined {
    let body = raw;
    if (this.#tokenPrefix.length > 0) {
      if (!body.startsWith(this.#tokenPrefix)) return undefined;
      body = body.slice(this.#tokenPrefix.length);
    }
    const dotIndex = body.indexOf(".");
    if (dotIndex <= 0 || dotIndex !== body.lastIndexOf(".")) return undefined;
    const sessionId = body.slice(0, dotIndex);
    const secret = body.slice(dotIndex + 1);
    if (sessionId.length === 0 || secret.length < 16) return undefined;
    return { sessionId, secret };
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
    if (this.#closed) {
      throw new AuthClosedError(`AuthService("${this.realm}") is closed.`);
    }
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
      // 事件总线监听异常隔离，不得影响认证主流程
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
