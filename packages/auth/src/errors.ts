/** 认证失败（401）的精确业务原因，便于前端按场景提示用户。 */
export type AuthUnauthenticatedReason =
  | "not_logged_in"
  | "invalid_token"
  | "expired"
  | "inactive"
  | "kicked"
  | "replaced";

/** 鉴权拒绝（403）的精确原因。 */
export type AuthForbiddenReason = "missing_role" | "missing_permission" | "policy_denied";

const DEFAULT_UNAUTHENTICATED_MESSAGE: Readonly<Record<AuthUnauthenticatedReason, string>> =
  Object.freeze({
    not_logged_in: "Authentication is required.",
    invalid_token: "Authentication token is invalid.",
    expired: "Authentication session has expired.",
    inactive: "Authentication session expired due to inactivity.",
    kicked: "Authentication session has been revoked by administrator.",
    replaced: "Authentication session was replaced by a newer login.",
  });

/** `@sunxjs/auth` 所有领域错误的基类；调用方应基于异常类（`instanceof`）与 `reason` 分支处理。 */
export class AuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 模块、服务、存储或中间件配置非法时抛出。 */
export class AuthConfigurationError extends AuthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export interface AuthUnauthenticatedErrorOptions extends ErrorOptions {
  readonly realm?: string;
  readonly sessionId?: string;
  readonly message?: string;
}

/**
 * 认证失败（未登录、令牌无效、已过期、空闲超时、被踢下线或被顶下线）时抛出。
 * 通过 `reason` 区分精确下线语义。
 */
export class AuthUnauthenticatedError extends AuthError {
  readonly reason: AuthUnauthenticatedReason;
  readonly realm: string;
  readonly sessionId?: string;

  constructor(reason: AuthUnauthenticatedReason, options: AuthUnauthenticatedErrorOptions = {}) {
    super(
      options.message ?? DEFAULT_UNAUTHENTICATED_MESSAGE[reason],
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.reason = reason;
    this.realm = options.realm ?? "default";
    if (options.sessionId !== undefined) {
      this.sessionId = options.sessionId;
    }
  }
}

export interface AuthForbiddenErrorOptions extends ErrorOptions {
  readonly realm?: string;
  readonly subjectId?: string;
  readonly missingRoles?: readonly string[];
  readonly missingPermissions?: readonly string[];
  readonly policyName?: string;
  readonly message?: string;
}

/** 鉴权拒绝（缺少角色、缺少权限或资源策略拒绝）时抛出。 */
export class AuthForbiddenError extends AuthError {
  readonly reason: AuthForbiddenReason;
  readonly realm: string;
  readonly subjectId?: string;
  readonly missingRoles?: readonly string[];
  readonly missingPermissions?: readonly string[];
  readonly policyName?: string;

  constructor(reason: AuthForbiddenReason, options: AuthForbiddenErrorOptions = {}) {
    const defaultMessage =
      reason === "missing_role"
        ? "Insufficient role privileges."
        : reason === "missing_permission"
          ? "Insufficient permissions."
          : options.policyName
            ? `Access denied by policy "${options.policyName}".`
            : "Access denied by authorization policy.";
    super(
      options.message ?? defaultMessage,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.reason = reason;
    this.realm = options.realm ?? "default";
    if (options.subjectId !== undefined) this.subjectId = options.subjectId;
    if (options.missingRoles !== undefined) {
      this.missingRoles = Object.freeze([...options.missingRoles]);
    }
    if (options.missingPermissions !== undefined) {
      this.missingPermissions = Object.freeze([...options.missingPermissions]);
    }
    if (options.policyName !== undefined) this.policyName = options.policyName;
  }
}

/** 密码哈希、令牌生成或签名加解密操作失败时抛出。 */
export class AuthCryptoError extends AuthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 底层会话存储读写或关闭失败时抛出。 */
export class AuthStoreError extends AuthError {
  readonly store: string;
  readonly operation: string;

  constructor(store: string, operation: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.store = store;
    this.operation = operation;
  }
}

/** 对已关闭的 `AuthService` 或 `AuthStore` 执行受限操作时抛出。 */
export class AuthClosedError extends AuthError {
  constructor(message = "Auth service or store is closed.") {
    super(message);
  }
}
