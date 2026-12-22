/**
 * `@sunxjs/auth` 公共根入口（零第三方运行时依赖，不耦合具体传输协议）。
 * HTTP、RPC、Redis 存储与测试契约请分别从 `@sunxjs/auth/http`、`@sunxjs/auth/rpc`、
 * `@sunxjs/auth/redis`、`@sunxjs/auth/testing` 子路径导入。
 */

// 领域异常体系
export {
  AuthClosedError,
  AuthConfigurationError,
  AuthCryptoError,
  AuthError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
} from "./src/errors.ts";
export type {
  AuthForbiddenErrorOptions,
  AuthForbiddenReason,
  AuthUnauthenticatedErrorOptions,
  AuthUnauthenticatedReason,
} from "./src/errors.ts";

// EventBus 稳定事件常量与负载类型
export { AUTH_EVENTS } from "./src/events.ts";
export type {
  AuthAuthzDeniedEvent,
  AuthEventName,
  AuthEventPayloadMap,
  AuthSessionKickedEvent,
  AuthSessionLoggedInEvent,
  AuthSessionLoggedOutEvent,
  AuthSessionRenewedEvent,
  AuthSessionReplacedEvent,
  AuthStoreFailedEvent,
  AuthTokenRejectedEvent,
} from "./src/events.ts";

// 基础契约与时钟
export { systemAuthClock } from "./src/contracts.ts";
export type {
  AuthCacheLike,
  AuthClock,
  AuthConcurrencyOptions,
  AuthConcurrencyPolicy,
  AuthMode,
  AuthObservation,
  AuthObservationOutcome,
  AuthObserver,
  AuthOperationKind,
  AuthSchema,
  AuthSession,
  AuthSessionRecord,
  AuthSessionStatus,
  AuthStore,
} from "./src/contracts.ts";

// 零依赖 Bun 原生与 Web Crypto 密码学原语
export {
  generateOpaqueToken,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqualBytes,
  timingSafeEqualString,
} from "./src/crypto/token.ts";
export type { GenerateOpaqueTokenOptions } from "./src/crypto/token.ts";

export { hashPassword, needsPasswordRehash, verifyPassword } from "./src/crypto/password.ts";
export type { PasswordAlgorithm, PasswordHashOptions } from "./src/crypto/password.ts";

export { decodeJwtHeader, decodeJwtPayload } from "./src/crypto/jwt/claims.ts";
export { signJwt, verifyJwt } from "./src/crypto/jwt/index.ts";
export type {
  JwtAlgorithm,
  JwtClaims,
  JwtHeader,
  JwtKeyRing,
  JwtSecret,
  JwtSignOptions,
  JwtVerifyOptions,
  VerifiedJwt,
} from "./src/crypto/jwt/types.ts";

// 通配符 RBAC 与资源级 Policy
export { definePolicy, evaluatePermissions, evaluateRoles, matchPermission } from "./src/rbac.ts";
export type {
  AuthCheckMode,
  AuthPolicy,
  PermissionEvaluationOptions,
  PermissionEvaluationResult,
  RoleEvaluationResult,
} from "./src/rbac.ts";

// 强类型多账号体系定义
export { DEFAULT_AUTH, defineAuth } from "./src/define-auth.ts";
export type {
  AuthDefinition,
  AuthSchemaOf,
  AuthServiceOf,
  DefineAuthOptions,
  DeviceOf,
  PermissionOf,
  RoleOf,
  SessionDataOf,
  SessionOf,
  SubjectIdOf,
} from "./src/define-auth.ts";

// AsyncLocalStorage 请求级只读认证上下文
export { getCurrentSession, requireCurrentSession, runWithAuthContext } from "./src/context.ts";

// 内置零依赖存储（内存 + 鸭子类型 Cache 适配器）
export { MemoryAuthStore } from "./src/stores/memory.ts";
export type { MemoryAuthStoreOptions } from "./src/stores/memory.ts";
export { CacheAuthStore } from "./src/stores/cache.ts";
export type { CacheAuthStoreOptions } from "./src/stores/cache.ts";

// 核心认证与鉴权服务
export { AuthService, createAuthService } from "./src/service/index.ts";
export type {
  AuthenticateResult,
  AuthJwtModeOptions,
  AuthPermissionCacheOptions,
  AuthServiceOptions,
  GrantedPermissionValue,
  LoginOptions,
  LoginResult,
  PermissionCheckOptions,
  RoleCheckOptions,
  VerifyDetailedResult,
  VerifyOptions,
} from "./src/service/index.ts";

// Core DI 动态模块
export { AuthModule } from "./src/module.ts";
export type {
  AuthModuleAsyncOptions,
  AuthModuleOptions,
  AuthRealmModuleAsyncOptions,
  AuthRealmModuleOptions,
} from "./src/module.ts";
