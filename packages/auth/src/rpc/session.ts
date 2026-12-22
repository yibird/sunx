import {
  createRpcStateKey,
  RPC_CODES,
  RpcError,
  type RpcCallContext,
  type RpcStateKey,
} from "@sunxjs/rpc";
import type { AuthSession } from "../contracts.ts";
import type { AuthDefinition, SessionOf } from "../define-auth.ts";
import {
  AuthClosedError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
} from "../errors.ts";

const REALM_RPC_STATE_KEYS = new Map<string, RpcStateKey<AuthSession<any>>>();
export const LAST_RPC_SESSION_KEY = createRpcStateKey<AuthSession<any>>("sunx.auth.rpc.session");

export function getRealmRpcStateKey(realm: string): RpcStateKey<AuthSession<any>> {
  let key = REALM_RPC_STATE_KEYS.get(realm);
  if (!key) {
    key = createRpcStateKey<AuthSession<any>>(`sunx.auth.rpc.session.${realm}`);
    REALM_RPC_STATE_KEYS.set(realm, key);
  }
  return key;
}

/** 将 `@sunxjs/auth` 领域异常映射为标准跨协议 `@sunxjs/rpc` `RpcError`。 */
export function authErrorToRpc(error: unknown): RpcError | undefined {
  if (error instanceof AuthUnauthenticatedError) {
    return new RpcError(RPC_CODES.Unauthenticated, error.message, {
      httpStatus: 401,
      cause: error,
      details: {
        realm: error.realm,
        reason: error.reason,
      },
    });
  }
  if (error instanceof AuthForbiddenError) {
    return new RpcError(RPC_CODES.PermissionDenied, error.message, {
      httpStatus: 403,
      cause: error,
      details: {
        realm: error.realm,
        reason: error.reason,
        ...(error.missingRoles === undefined ? {} : { missingRoles: error.missingRoles }),
        ...(error.missingPermissions === undefined
          ? {}
          : { missingPermissions: error.missingPermissions }),
        ...(error.policyName === undefined ? {} : { policyName: error.policyName }),
      },
    });
  }
  if (error instanceof AuthStoreError || error instanceof AuthClosedError) {
    return new RpcError(RPC_CODES.Unavailable, "Authentication service temporarily unavailable.", {
      httpStatus: 503,
      cause: error,
    });
  }
  return undefined;
}

/** 从 `RpcCallContext` 读取已认证会话。 */
export function getRpcSession(ctx: RpcCallContext): AuthSession | undefined;
export function getRpcSession<TDef extends AuthDefinition<any>>(
  ctx: RpcCallContext,
  auth: TDef,
): SessionOf<TDef> | undefined;
export function getRpcSession(ctx: RpcCallContext, realm: string): AuthSession | undefined;
export function getRpcSession(
  ctx: RpcCallContext,
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> | undefined {
  const key =
    authOrRealm === undefined
      ? LAST_RPC_SESSION_KEY
      : REALM_RPC_STATE_KEYS.get(typeof authOrRealm === "string" ? authOrRealm : authOrRealm.realm);
  if (!key) return undefined;
  return ctx.get(key);
}

/** 读取 `RpcCallContext` 已认证会话；未认证时抛出标准 `UNAUTHENTICATED` `RpcError`。 */
export function requireRpcSession(ctx: RpcCallContext): AuthSession;
export function requireRpcSession<TDef extends AuthDefinition<any>>(
  ctx: RpcCallContext,
  auth: TDef,
): SessionOf<TDef>;
export function requireRpcSession(ctx: RpcCallContext, realm: string): AuthSession;
export function requireRpcSession(
  ctx: RpcCallContext,
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> {
  const session =
    authOrRealm === undefined
      ? getRpcSession(ctx)
      : typeof authOrRealm === "string"
        ? getRpcSession(ctx, authOrRealm)
        : getRpcSession(ctx, authOrRealm);
  if (session !== undefined) return session;
  const realm =
    authOrRealm === undefined
      ? "default"
      : typeof authOrRealm === "string"
        ? authOrRealm
        : authOrRealm.realm;
  throw authErrorToRpc(new AuthUnauthenticatedError("not_logged_in", { realm }))!;
}
