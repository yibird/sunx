import { AuthConfigurationError } from "./errors.ts";
import { isNumber } from "@sunxjs/core/internal";

/** 可注入时钟契约，便于单测确定性推进时间测试过期与滑动续期。 */
export interface AuthClock {
  now(): number;
}

/** 默认系统时钟。 */
export const systemAuthClock: AuthClock = Object.freeze({
  now: () => Date.now(),
});

/**
 * 校验正整数毫秒时长（拒绝字符串、小数、0、负数与非有限数）。
 */
export function assertDuration(input: unknown, label = "duration"): number {
  if (!isNumber(input) || !Number.isFinite(input) || !Number.isInteger(input) || input < 1) {
    throw new AuthConfigurationError(`${label} must be a positive integer number of milliseconds.`);
  }
  return input;
}

/** 校验允许 `0`（显式禁用）的非负整数毫秒时长。 */
export function assertNonNegativeDuration(input: unknown, label = "duration"): number {
  if (input === 0) return 0;
  return assertDuration(input, label);
}

/** 强类型账号体系 Schema，用于约束 realm、主体 ID、角色、权限、设备与自定义会话载荷。 */
export interface AuthSchema<
  TRealm extends string = string,
  TSubjectId extends string = string,
  TRole extends string = string,
  TPermission extends string = string,
  TDevice extends string = string,
  TData extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly realm: TRealm;
  readonly subjectId: TSubjectId;
  readonly role: TRole;
  readonly permission: TPermission;
  readonly device: TDevice;
  readonly data: TData;
}

/** 面向业务代码暴露的不可变会话视图（不包含底层 `tokenHash` 等存储内部字段）。 */
export interface AuthSession<TSchema extends AuthSchema = AuthSchema> {
  readonly sessionId: string;
  readonly realm: TSchema["realm"];
  readonly subjectId: TSchema["subjectId"];
  readonly device?: TSchema["device"];
  readonly data: Readonly<TSchema["data"]>;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly expiresAt: number;
  readonly activeExpiresAt?: number;
}

/** 底层会话记录状态：活跃、管理员踢出、或同端/超限顶出。 */
export type AuthSessionStatus = "active" | "kicked" | "replaced";

/** 写入 `AuthStore` 的完整会话记录（仅存令牌摘要 `tokenHash`，绝不存明文令牌）。 */
export interface AuthSessionRecord {
  readonly sessionId: string;
  readonly realm: string;
  readonly subjectId: string;
  readonly tokenHash: string;
  readonly device?: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly expiresAt: number;
  readonly activeExpiresAt?: number;
  readonly status: AuthSessionStatus;
  readonly revokedAt?: number;
  readonly revokeReason?: "kicked" | "replaced";
}

/** 认证令牌模式：有状态随机令牌、纯无状态 JWT、或带服务端治理能力的混合 JWT。 */
export type AuthMode = "stateful" | "jwt" | "hybrid-jwt";

/** 多端并发登录策略。 */
export type AuthConcurrencyPolicy = "allow" | "replace-same-device" | "replace-all";

export interface AuthConcurrencyOptions {
  /** 并发策略，默认 `"allow"`。 */
  readonly policy?: AuthConcurrencyPolicy;
  /** 同一主体在当前 realm 下允许同时在线的最大会话数；超限时按创建时间淘汰最旧会话并标记 `"replaced"`。 */
  readonly maxSessions?: number;
}

/** 会话存储契约（Memory、Cache、Redis 或自定义数据库存储均实现该接口）。 */
export interface AuthStore {
  readonly name: string;
  /** 按 `(realm, sessionId)` 读取会话记录（含未过期的 tombstones）；不存在或已过物理 TTL 返回 `undefined`。 */
  getSession(realm: string, sessionId: string): Promise<AuthSessionRecord | undefined>;
  /**
   * 写入或更新会话记录并设置物理过期时长 `ttl`（毫秒）。
   * - `record.status === "active"` 时维护主体活跃会话索引；
   * - 非 `"active"`（如 `"kicked"` / `"replaced"` 墓碑）时将其移出主体活跃会话索引。
   */
  setSession(record: AuthSessionRecord, ttl: number): Promise<void>;
  /** 删除会话记录并清理主体活跃会话索引；删除前存在返回 `true`。 */
  deleteSession(realm: string, sessionId: string, subjectId?: string): Promise<boolean>;
  /**
   * 返回 `(realm, subjectId)` 下所有处于 `"active"` 且未过期的会话记录，按 `createdAt` 升序排列。
   */
  listSubjectSessions(realm: string, subjectId: string): Promise<readonly AuthSessionRecord[]>;
  /**
   * 可选原子滑动续期：仅当当前记录仍处于 `"active"` 且未过期时更新活跃时间戳与 TTL，
   * 防止并发踢出/顶出后的已撤销会话被续期覆盖复活。
   */
  touchSession?(
    realm: string,
    sessionId: string,
    update: {
      readonly lastActiveAt: number;
      readonly expiresAt: number;
      readonly activeExpiresAt?: number;
    },
    ttl: number,
  ): Promise<boolean>;
  /** 可选释放底层连接或定时器资源。 */
  close?(): Promise<void>;
}

/** 最小鸭子类型缓存接口，与 `@sunxjs/cache` 的 `Cache` / `ScopedCache` 结构兼容且零硬依赖。 */
export interface AuthCacheLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: any, options?: { readonly ttl?: number }): Promise<void>;
  del(key: string): Promise<boolean>;
  close?(): Promise<void>;
}

export type AuthOperationKind = "login" | "verify" | "logout" | "kickout" | "authorize" | "renew";

export type AuthObservationOutcome = "success" | "denied" | "error";

/** 低基数旁路观测快照（冻结对象，不包含明文令牌或敏感数据）。 */
export interface AuthObservation {
  readonly operation: AuthOperationKind;
  readonly outcome: AuthObservationOutcome;
  readonly realm: string;
  readonly duration: number;
  readonly reason?: string;
  readonly error?: unknown;
}

/** 可插拔旁路观测钩子；异常会被隔离，不影响认证主流程。 */
export interface AuthObserver {
  onOperation?(observation: AuthObservation): void | Promise<void>;
}
