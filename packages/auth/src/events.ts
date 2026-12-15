import type { AuthForbiddenReason, AuthUnauthenticatedReason } from "./errors.ts";

/**
 * `@sunxjs/auth` 发布的 `@sunxjs/core` `EventBus` 稳定事件名常量。
 * 遵循 `<domain>.<subject>.<action>` 规范；所有事件负载均冻结且不包含明文令牌。
 */
export const AUTH_EVENTS = Object.freeze({
  SessionLoggedIn: "auth.session.loggedIn",
  SessionLoggedOut: "auth.session.loggedOut",
  SessionKicked: "auth.session.kicked",
  SessionReplaced: "auth.session.replaced",
  SessionRenewed: "auth.session.renewed",
  TokenRejected: "auth.token.rejected",
  AuthzDenied: "auth.authz.denied",
  StoreFailed: "auth.store.failed",
} as const);

export type AuthEventName = (typeof AUTH_EVENTS)[keyof typeof AUTH_EVENTS];

export interface AuthSessionLoggedInEvent {
  readonly realm: string;
  readonly sessionId: string;
  readonly subjectId: string;
  readonly device?: string;
  readonly expiresAt: number;
  readonly activeExpiresAt?: number;
  readonly replacedSessionIds: readonly string[];
  readonly timestamp: number;
}

export interface AuthSessionLoggedOutEvent {
  readonly realm: string;
  readonly sessionId: string;
  readonly subjectId?: string;
  readonly device?: string;
  readonly timestamp: number;
}

export interface AuthSessionKickedEvent {
  readonly realm: string;
  readonly sessionId: string;
  readonly subjectId: string;
  readonly device?: string;
  readonly timestamp: number;
}

export interface AuthSessionReplacedEvent {
  readonly realm: string;
  readonly sessionId: string;
  readonly subjectId: string;
  readonly device?: string;
  readonly replacedBySessionId: string;
  readonly timestamp: number;
}

export interface AuthSessionRenewedEvent {
  readonly realm: string;
  readonly sessionId: string;
  readonly subjectId: string;
  readonly device?: string;
  readonly lastActiveAt: number;
  readonly activeExpiresAt?: number;
  readonly timestamp: number;
}

export interface AuthTokenRejectedEvent {
  readonly realm: string;
  readonly reason: AuthUnauthenticatedReason;
  readonly sessionId?: string;
  readonly timestamp: number;
}

export interface AuthAuthzDeniedEvent {
  readonly realm: string;
  readonly subjectId: string;
  readonly sessionId: string;
  readonly reason: AuthForbiddenReason;
  readonly missingRoles?: readonly string[];
  readonly missingPermissions?: readonly string[];
  readonly policyName?: string;
  readonly timestamp: number;
}

export interface AuthStoreFailedEvent {
  readonly realm: string;
  readonly store: string;
  readonly operation: string;
  readonly message: string;
  readonly timestamp: number;
}

/** 强类型事件负载映射，便于与 `@sunxjs/core` `EventBus<AuthEventPayloadMap>` 配合。 */
export interface AuthEventPayloadMap {
  readonly [AUTH_EVENTS.SessionLoggedIn]: AuthSessionLoggedInEvent;
  readonly [AUTH_EVENTS.SessionLoggedOut]: AuthSessionLoggedOutEvent;
  readonly [AUTH_EVENTS.SessionKicked]: AuthSessionKickedEvent;
  readonly [AUTH_EVENTS.SessionReplaced]: AuthSessionReplacedEvent;
  readonly [AUTH_EVENTS.SessionRenewed]: AuthSessionRenewedEvent;
  readonly [AUTH_EVENTS.TokenRejected]: AuthTokenRejectedEvent;
  readonly [AUTH_EVENTS.AuthzDenied]: AuthAuthzDeniedEvent;
  readonly [AUTH_EVENTS.StoreFailed]: AuthStoreFailedEvent;
}
