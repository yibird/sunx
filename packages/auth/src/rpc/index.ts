import type { RpcCallContext, RpcInterceptor } from "@sunxjs/rpc";
import { runWithAuthContext } from "../context.ts";
import type { AuthSchema, AuthSession } from "../contracts.ts";
import type { AuthDefinition } from "../define-auth.ts";
import { AuthConfigurationError, AuthUnauthenticatedError } from "../errors.ts";
import { AuthService } from "../service/index.ts";
import {
  RPC_AUTH_META_FIELD,
  type RpcProcedureAuthMeta,
  rpcAuthMeta,
  readProcedureAuthMeta,
} from "./metadata.ts";
import type { RpcAuthCookieOptions, RpcAuthOptions } from "./types.ts";
import {
  LAST_RPC_SESSION_KEY,
  getRealmRpcStateKey,
  authErrorToRpc,
  getRpcSession,
  requireRpcSession,
} from "./session.ts";
import { normalizeCookieSecrets, serializeSetCookie } from "./cookies.ts";
import { extractRpcToken } from "./tokens.ts";

export { RPC_AUTH_META_FIELD, type RpcProcedureAuthMeta, rpcAuthMeta } from "./metadata.ts";
export type { RpcAuthCookieOptions, RpcAuthOptions } from "./types.ts";
export { authErrorToRpc, getRpcSession, requireRpcSession } from "./session.ts";

/**
 * `@sunxjs/rpc` 认证与鉴权洋葱拦截器：同时覆盖 Unary (`query` / `mutation`) 与 `stream` 过程，
 * 自动写入 `RpcCallContext` 状态与 `AsyncLocalStorage` 上下文，并按 Connect / gRPC 规范映射 401/403 错误。
 */
export function rpcAuth<TSchema extends AuthSchema>(
  service: AuthService<TSchema>,
  options: RpcAuthOptions = {},
): RpcInterceptor {
  if (!service || !(service instanceof AuthService)) {
    throw new AuthConfigurationError("rpcAuth() requires an AuthService instance.");
  }
  const defaultProtected = options.defaultProtected ?? false;
  const resolveOptionalSession = options.resolveOptionalSession ?? true;
  const realmStateKey = getRealmRpcStateKey(service.realm);
  const cookieSecrets = normalizeCookieSecrets(options.cookieSecret);
  const cookieOpts: RpcAuthCookieOptions = options.cookieOptions ?? {};
  const refreshCookieOnRenew = options.refreshCookieOnRenew ?? true;
  const clearCookieOnUnauthorized = options.clearCookieOnUnauthorized ?? true;

  return async <T>(ctx: RpcCallContext, next: () => Promise<T>): Promise<T> => {
    if (options.skip && options.skip(ctx)) {
      return next();
    }

    const meta = readProcedureAuthMeta(ctx);
    const belongsToOtherRealm = meta?.realm !== undefined && meta.realm !== service.realm;
    const hasRequirements =
      meta !== undefined &&
      (meta.required === true ||
        meta.roles !== undefined ||
        meta.permissions !== undefined ||
        meta.policy !== undefined);
    const isRequired =
      !belongsToOtherRealm && (meta?.public === true ? false : hasRequirements || defaultProtected);

    const extracted = extractRpcToken(ctx.headers, options, cookieSecrets);

    if (!isRequired) {
      if (!extracted || !resolveOptionalSession) {
        return next();
      }
      const auth = await service.authenticate(extracted.token);
      if (!auth.ok) {
        if (extracted.source === "cookie" && options.cookieName && clearCookieOnUnauthorized) {
          ctx.responseHeaders.append(
            "set-cookie",
            serializeSetCookie(options.cookieName, "", cookieOpts, undefined, 0),
          );
        }
        return next();
      }
      ctx.set(realmStateKey, auth.session);
      ctx.set(LAST_RPC_SESSION_KEY, auth.session);
      if (
        auth.renewed &&
        extracted.source === "cookie" &&
        options.cookieName &&
        refreshCookieOnRenew
      ) {
        const maxAgeSec = Math.max(1, Math.floor((auth.session.expiresAt - Date.now()) / 1000));
        ctx.responseHeaders.append(
          "set-cookie",
          serializeSetCookie(
            options.cookieName,
            extracted.token,
            cookieOpts,
            cookieSecrets,
            maxAgeSec,
          ),
        );
      }
      return runWithAuthContext(auth.session, () => next());
    }

    if (!extracted) {
      throw authErrorToRpc(
        new AuthUnauthenticatedError("not_logged_in", { realm: service.realm }),
      )!;
    }

    let verified;
    try {
      verified = await service.verifyDetailed(extracted.token);
    } catch (error) {
      if (
        error instanceof AuthUnauthenticatedError &&
        extracted.source === "cookie" &&
        options.cookieName &&
        clearCookieOnUnauthorized
      ) {
        ctx.responseHeaders.append(
          "set-cookie",
          serializeSetCookie(options.cookieName, "", cookieOpts, undefined, 0),
        );
      }
      const mapped = authErrorToRpc(error);
      if (mapped) throw mapped;
      throw error;
    }

    const { session, renewed } = verified;
    ctx.set(realmStateKey, session);
    ctx.set(LAST_RPC_SESSION_KEY, session);
    if (renewed && extracted.source === "cookie" && options.cookieName && refreshCookieOnRenew) {
      const maxAgeSec = Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000));
      ctx.responseHeaders.append(
        "set-cookie",
        serializeSetCookie(
          options.cookieName,
          extracted.token,
          cookieOpts,
          cookieSecrets,
          maxAgeSec,
        ),
      );
    }

    try {
      if (meta?.roles !== undefined) {
        await service.requireRoles(session, meta.roles, {
          ...(meta.roleMode === undefined ? {} : { mode: meta.roleMode }),
        });
      }
      if (meta?.permissions !== undefined) {
        await service.requirePermissions(session, meta.permissions, {
          ...(meta.permissionMode === undefined ? {} : { mode: meta.permissionMode }),
          ...(meta.orRole === undefined ? {} : { orRole: meta.orRole }),
        });
      }
      if (meta?.policy !== undefined) {
        await service.authorize(session, meta.policy, ctx);
      }
    } catch (error) {
      const mapped = authErrorToRpc(error);
      if (mapped) throw mapped;
      throw error;
    }

    return runWithAuthContext(session, () => next());
  };
}

export interface RpcAuthToolkit<TSchema extends AuthSchema> {
  readonly auth: AuthDefinition<TSchema>;
  readonly realm: TSchema["realm"];
  meta(options?: Omit<RpcProcedureAuthMeta<TSchema>, "realm" | "public">): {
    readonly [RPC_AUTH_META_FIELD]: RpcProcedureAuthMeta<TSchema>;
  };
  publicMeta(): { readonly [RPC_AUTH_META_FIELD]: RpcProcedureAuthMeta<TSchema> };
  interceptor(service: AuthService<TSchema>, options?: RpcAuthOptions): RpcInterceptor;
  getSession(ctx: RpcCallContext): AuthSession<TSchema> | undefined;
  requireSession(ctx: RpcCallContext): AuthSession<TSchema>;
}

/** 为指定 `AuthDefinition` 绑定强类型 `@sunxjs/rpc` 过程元数据与拦截器工具集。 */
export function createRpcAuth<TSchema extends AuthSchema>(
  auth: AuthDefinition<TSchema>,
  defaultOptions: RpcAuthOptions = {},
): RpcAuthToolkit<TSchema> {
  if (!auth || typeof auth !== "object" || !auth.token) {
    throw new AuthConfigurationError(
      "createRpcAuth requires an AuthDefinition created by defineAuth().",
    );
  }
  const frozenOptions = Object.freeze({ ...defaultOptions });

  const toolkit: RpcAuthToolkit<TSchema> = {
    auth,
    realm: auth.realm,

    meta(options = {}) {
      return rpcAuthMeta<TSchema>({
        required: true,
        ...options,
        realm: auth.realm,
      });
    },

    publicMeta() {
      return rpcAuthMeta<TSchema>({
        public: true,
        realm: auth.realm,
      });
    },

    interceptor(service, options) {
      return rpcAuth(service, options ? { ...frozenOptions, ...options } : frozenOptions);
    },

    getSession(ctx) {
      return getRpcSession(ctx, auth);
    },

    requireSession(ctx) {
      return requireRpcSession(ctx, auth);
    },
  };

  return Object.freeze(toolkit);
}
