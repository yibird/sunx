import type { EventBus, Logger } from "@sunxjs/core";
import type {
  AuthCacheLike,
  AuthClock,
  AuthConcurrencyOptions,
  AuthMode,
  AuthObserver,
  AuthSchema,
  AuthSession,
  AuthStore,
} from "../contracts.ts";
import type { JwtAlgorithm, JwtClaims, JwtKeyRing, JwtSecret } from "../crypto/jwt/types.ts";
import type { AuthDefinition } from "../define-auth.ts";
import type { AuthUnauthenticatedError } from "../errors.ts";
import type { AuthCheckMode } from "../rbac.ts";

export const DEFAULT_TTL_MS = 7 * 86_400_000; // 7d
export const DEFAULT_RENEW_THROTTLE_MS = 60_000; // 1m
export const DEFAULT_TOMBSTONE_TTL_MS = 86_400_000; // 24h
export const DEFAULT_PERMISSION_CACHE_TTL_MS = 300_000; // 5m
export const DEFAULT_TOKEN_BYTE_LENGTH = 32;

export const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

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
  readonly auth?: AuthDefinition<TSchema>;
  readonly mode?: AuthMode;
  readonly store?: AuthStore;
  readonly ownsStore?: boolean;
  readonly ttl?: number;
  readonly activeTimeout?: number;
  readonly renewThrottle?: number;
  readonly tombstoneTtl?: number;
  readonly tokenByteLength?: number;
  readonly tokenPrefix?: string;
  readonly concurrency?: AuthConcurrencyOptions;
  readonly jwt?: AuthJwtModeOptions;
  readonly resolveRoles?: (
    subjectId: TSchema["subjectId"],
    session: AuthSession<TSchema>,
  ) => readonly TSchema["role"][] | Promise<readonly TSchema["role"][]>;
  readonly resolvePermissions?: (
    subjectId: TSchema["subjectId"],
    session: AuthSession<TSchema>,
  ) =>
    | readonly GrantedPermissionValue<TSchema["permission"]>[]
    | Promise<readonly GrantedPermissionValue<TSchema["permission"]>[]>;
  readonly permissionCache?: AuthPermissionCacheOptions;
  readonly clock?: AuthClock;
  readonly logger?: Logger;
  readonly eventBus?: EventBus;
  readonly observers?: readonly AuthObserver[];
}

export interface LoginOptions<TSchema extends AuthSchema = AuthSchema> {
  readonly device?: TSchema["device"];
  readonly data?: TSchema["data"];
  readonly ttl?: number;
  readonly activeTimeout?: number;
}

export interface LoginResult<TSchema extends AuthSchema = AuthSchema> {
  readonly token: string;
  readonly session: AuthSession<TSchema>;
  readonly replacedSessionIds: readonly string[];
}

export interface VerifyOptions {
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

export interface NormalizedJwtConfig {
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

export interface AuthJwtPayload extends JwtClaims {
  readonly realm?: string;
  readonly dev?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}
