import {
  createRpcStateKey,
  RPC_CODES,
  RpcError,
  type RpcCallContext,
  type RpcInterceptor,
  type RpcStateKey,
} from "@sunxjs/rpc";
import { runWithAuthContext } from "./context.ts";
import type { AuthSchema, AuthSession } from "./contracts.ts";
import { timingSafeEqualString } from "./crypto/token.ts";
import type { AuthDefinition, SessionOf } from "./define-auth.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
} from "./errors.ts";
import type { AuthCheckMode, AuthPolicy } from "./rbac.ts";
import { AuthService } from "./service.ts";

/** RPC 过程 `meta` 中存放认证/鉴权规则的保留字段名。 */
export const RPC_AUTH_META_FIELD = "auth" as const;

export interface RpcProcedureAuthMeta<TSchema extends AuthSchema = AuthSchema> {
  /** 显式标记为公开过程（可豁免 `defaultProtected: true`）。 */
  readonly public?: boolean;
  /** 归属账号体系 realm（多账号体系共存时避免互相拦截）。 */
  readonly realm?: TSchema["realm"];
  /** 要求必须登录认证（声明 roles / permissions / policy 时自动为 `true`）。 */
  readonly required?: boolean;
  readonly roles?: TSchema["role"] | readonly TSchema["role"][];
  readonly roleMode?: AuthCheckMode;
  readonly permissions?: TSchema["permission"] | readonly TSchema["permission"][];
  readonly permissionMode?: AuthCheckMode;
  readonly orRole?: TSchema["role"] | readonly TSchema["role"][];
  readonly policy?:
    | AuthPolicy<AuthSession<TSchema>, RpcCallContext>
    | ((session: AuthSession<TSchema>, ctx: RpcCallContext) => boolean | Promise<boolean>);
}

export interface RpcAuthCookieOptions {
  readonly path?: string;
  readonly domain?: string;
  readonly maxAge?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: "strict" | "lax" | "none";
}

export interface RpcAuthOptions {
  /** 提取令牌的请求头名称，默认 `"authorization"`。 */
  readonly header?: string;
  /** 认证方案前缀，默认 `"Bearer"`（大小写不敏感）；设为 `null` 或 `""` 直接读取整头。 */
  readonly scheme?: string | null;
  /** 可选 Cookie 名称（若配置则在请求头无令牌时回退解析 `Cookie` 头）。 */
  readonly cookieName?: string;
  /** 可选 HMAC-SHA256 签名密钥（支持密钥轮换数组），兼容 `@sunxjs/http` `CookieJar` 签名格式 `s:<value>.<mac>`。 */
  readonly cookieSecret?: string | readonly string[];
  /** 续期回写 / 清理 `Set-Cookie` 时的默认属性（默认 `{ httpOnly: true, sameSite: "lax", path: "/" }`）。 */
  readonly cookieOptions?: RpcAuthCookieOptions;
  /** 当滑动续期生效且令牌来自 Cookie 时是否同步回写 `Set-Cookie`，默认 `true`。 */
  readonly refreshCookieOnRenew?: boolean;
  /** 当 Cookie 令牌无效/过期/被踢/被顶时是否清理 Cookie，默认 `true`。 */
  readonly clearCookieOnUnauthorized?: boolean;
  /** 是否默认保护所有未声明 `{ auth: { public: true } }` 的 RPC 过程，默认 `false`。 */
  readonly defaultProtected?: boolean;
  /** 在公开过程上携带合法令牌时，是否顺带解析并挂载会话，默认 `true`。 */
  readonly resolveOptionalSession?: boolean;
  /** 跳过指定 RPC 调用的认证拦截（如健康检查过程）。 */
  readonly skip?: (ctx: RpcCallContext) => boolean;
}

const REALM_RPC_STATE_KEYS = new Map<string, RpcStateKey<AuthSession<any>>>();
const LAST_RPC_SESSION_KEY = createRpcStateKey<AuthSession<any>>("sunx.auth.rpc.session");

function getRealmRpcStateKey(realm: string): RpcStateKey<AuthSession<any>> {
  let key = REALM_RPC_STATE_KEYS.get(realm);
  if (!key) {
    key = createRpcStateKey<AuthSession<any>>(`sunx.auth.rpc.session.${realm}`);
    REALM_RPC_STATE_KEYS.set(realm, key);
  }
  return key;
}

function parseCookieHeader(header: string | null, cookieName: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name !== cookieName) continue;
    let value = part.slice(idx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

function normalizeCookieSecrets(
  secret: string | readonly string[] | undefined,
): readonly string[] | undefined {
  if (secret === undefined) return undefined;
  const list = typeof secret === "string" ? [secret] : secret;
  if (!Array.isArray(list) || list.length === 0 || list.some((k) => typeof k !== "string" || !k)) {
    throw new AuthConfigurationError(
      "RpcAuthOptions.cookieSecret must be a non-empty string or non-empty string array.",
    );
  }
  return list;
}

function cookieMac(name: string, value: string, secret: string): string {
  return Buffer.from(
    new Bun.CryptoHasher("sha256", secret).update(name).update("=").update(value).digest(),
  ).toString("base64url");
}

function verifySignedCookie(
  name: string,
  raw: string,
  secrets: readonly string[],
): string | undefined {
  if (!raw.startsWith("s:")) return undefined;
  const dot = raw.lastIndexOf(".");
  if (dot < 2) return undefined;
  const value = raw.slice(2, dot);
  const mac = raw.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(mac)) return undefined;
  for (const secret of secrets) {
    if (timingSafeEqualString(cookieMac(name, value, secret), mac)) return value;
  }
  return undefined;
}

function serializeSetCookie(
  name: string,
  value: string,
  opts: RpcAuthCookieOptions,
  secrets: readonly string[] | undefined,
  maxAgeSec?: number,
): string {
  const finalVal =
    secrets && value.length > 0 ? `s:${value}.${cookieMac(name, value, secrets[0]!)}` : value;
  const parts = [`${name}=${encodeURIComponent(finalVal)}`];
  const path = opts.path ?? "/";
  if (path) parts.push(`Path=${path}`);
  if (opts.domain) parts.push(`Domain=${opts.domain}`);
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  else if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  if (value.length === 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  if (opts.secure === true) parts.push("Secure");
  const sameSite = opts.sameSite ?? "lax";
  parts.push(`SameSite=${sameSite[0]!.toUpperCase()}${sameSite.slice(1)}`);
  return parts.join("; ");
}

function extractRpcToken(
  headers: Headers,
  options: RpcAuthOptions,
  secrets: readonly string[] | undefined,
): { readonly token: string; readonly source: "header" | "cookie" } | undefined {
  const headerName = options.header ?? "authorization";
  const scheme = options.scheme === undefined ? "Bearer" : options.scheme;
  const raw = headers.get(headerName);
  if (raw) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (scheme === null || scheme === "") {
        return { token: trimmed, source: "header" };
      }
      const prefix = `${scheme} `;
      if (
        trimmed.length > prefix.length &&
        trimmed.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
      ) {
        const token = trimmed.slice(prefix.length).trim();
        if (token.length > 0) return { token, source: "header" };
      }
    }
  }
  if (options.cookieName) {
    const rawCookie = parseCookieHeader(headers.get("cookie"), options.cookieName);
    if (rawCookie && rawCookie.length > 0) {
      const token = secrets
        ? verifySignedCookie(options.cookieName, rawCookie, secrets)
        : rawCookie;
      if (token && token.length > 0) return { token, source: "cookie" };
    }
  }
  return undefined;
}

/** 构造用于 `defineProcedure.meta(...)` 的认证元数据片段。 */
export function rpcAuthMeta<TSchema extends AuthSchema = AuthSchema>(
  meta: RpcProcedureAuthMeta<TSchema>,
): { readonly [RPC_AUTH_META_FIELD]: RpcProcedureAuthMeta<TSchema> } {
  return Object.freeze({
    [RPC_AUTH_META_FIELD]: Object.freeze({ ...meta }),
  });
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

function readProcedureAuthMeta(ctx: RpcCallContext): RpcProcedureAuthMeta<any> | undefined {
  const raw = ctx.meta?.[RPC_AUTH_META_FIELD];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  return raw as RpcProcedureAuthMeta<any>;
}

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
