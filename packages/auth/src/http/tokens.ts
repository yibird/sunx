import {
  createStateKey,
  ForbiddenError,
  HttpError,
  ServiceUnavailableError,
  UnauthorizedError,
  type CookieOptions,
  type HttpContext,
  type StateKey,
} from "@sunxjs/http";
import type { AuthSession } from "../contracts.ts";
import type { AuthDefinition, SessionOf } from "../define-auth.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
} from "../errors.ts";
import type {
  ExtractedHttpToken,
  HttpAuthOptions,
  HttpTokenSource,
  NormalizedCookieConfig,
} from "./types.ts";

const REALM_HTTP_STATE_KEYS = new Map<string, StateKey<AuthSession<any>>>();
const LAST_HTTP_SESSION_KEY = createStateKey<AuthSession<any>>("sunx.auth.http.session");

function getRealmHttpStateKey(realm: string): StateKey<AuthSession<any>> {
  let key = REALM_HTTP_STATE_KEYS.get(realm);
  if (!key) {
    key = createStateKey<AuthSession<any>>(`sunx.auth.http.session.${realm}`);
    REALM_HTTP_STATE_KEYS.set(realm, key);
  }
  return key;
}

export function normalizeCookieConfig(
  cookie: HttpAuthOptions["cookie"],
  realm: string,
): NormalizedCookieConfig | undefined {
  if (cookie === undefined || cookie === false) return undefined;
  const defaultName = realm === "default" ? "sunx_token" : `sunx_${realm}_token`;
  const defaultOptions: CookieOptions = { httpOnly: true, sameSite: "lax", path: "/" };
  if (cookie === true) {
    return {
      name: defaultName,
      options: defaultOptions,
      clearOnUnauthorized: true,
      refreshOnRenew: true,
    };
  }
  if (typeof cookie === "string") {
    if (cookie.trim().length === 0) {
      throw new AuthConfigurationError("HTTP auth cookie name must be a non-empty string.");
    }
    return {
      name: cookie.trim(),
      options: defaultOptions,
      clearOnUnauthorized: true,
      refreshOnRenew: true,
    };
  }
  return {
    name: cookie.name?.trim() || defaultName,
    ...(cookie.secret === undefined ? {} : { secret: cookie.secret }),
    options: { ...defaultOptions, ...cookie.options },
    clearOnUnauthorized: cookie.clearOnUnauthorized ?? true,
    refreshOnRenew: cookie.refreshOnRenew ?? true,
  };
}

function defaultSourcesFor(
  cookieCfg: NormalizedCookieConfig | undefined,
): readonly HttpTokenSource[] {
  return cookieCfg ? ["header", "cookie"] : ["header"];
}

function extractHeaderToken(
  headers: Headers,
  headerName: string,
  scheme: string | null,
): string | undefined {
  const raw = headers.get(headerName);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (scheme === null || scheme === "") return trimmed;

  const prefix = `${scheme} `;
  if (trimmed.length <= prefix.length) return undefined;
  if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return undefined;
  const token = trimmed.slice(prefix.length).trim();
  return token.length > 0 ? token : undefined;
}

export function extractHttpTokenWithConfig(
  ctx: Pick<HttpContext, "headers" | "cookies" | "query">,
  options: HttpAuthOptions,
  cookieCfg: NormalizedCookieConfig | undefined,
): ExtractedHttpToken | undefined {
  const sources = options.sources ?? defaultSourcesFor(cookieCfg);
  const headerName = options.header ?? "authorization";
  const scheme = options.scheme === undefined ? "Bearer" : options.scheme;
  const queryParam = options.queryParam ?? "token";

  for (const source of sources) {
    if (source === "header") {
      const token = extractHeaderToken(ctx.headers, headerName, scheme);
      if (token !== undefined) return { token, source: "header" };
    } else if (source === "cookie" && cookieCfg) {
      const token =
        cookieCfg.secret !== undefined
          ? ctx.cookies.getSigned(cookieCfg.name, cookieCfg.secret)
          : ctx.cookies.get(cookieCfg.name);
      if (token !== undefined && token.length > 0) return { token, source: "cookie" };
    } else if (source === "query") {
      const token = ctx.query.get(queryParam)?.trim();
      if (token !== undefined && token.length > 0) return { token, source: "query" };
    }
  }
  return undefined;
}

/** 按配置的优先级从 HTTP 请求中提取认证令牌（默认不读取 URL Query 参数）。 */
export function extractHttpToken(
  ctx: Pick<HttpContext, "headers" | "cookies" | "query">,
  options: HttpAuthOptions = {},
  realm = "default",
): ExtractedHttpToken | undefined {
  return extractHttpTokenWithConfig(ctx, options, normalizeCookieConfig(options.cookie, realm));
}

function buildCookieDeleteOptions(opts: CookieOptions): CookieOptions {
  return {
    ...(opts.path === undefined ? {} : { path: opts.path }),
    ...(opts.domain === undefined ? {} : { domain: opts.domain }),
    ...(opts.secure === undefined ? {} : { secure: opts.secure }),
    ...(opts.sameSite === undefined ? {} : { sameSite: opts.sameSite }),
    ...(opts.httpOnly === undefined ? {} : { httpOnly: opts.httpOnly }),
  };
}

export function writeAuthCookie(
  cookies: HttpContext["cookies"],
  cfg: NormalizedCookieConfig,
  token: string,
  maxAgeMs?: number,
): void {
  const cookieOpts: CookieOptions = {
    ...cfg.options,
    ...(maxAgeMs !== undefined && cfg.options.maxAge === undefined
      ? { maxAge: Math.max(1, Math.floor(maxAgeMs / 1000)) }
      : {}),
  };
  if (cfg.secret !== undefined) {
    cookies.setSigned(cfg.name, token, cfg.secret, cookieOpts);
  } else {
    cookies.set(cfg.name, token, cookieOpts);
  }
}

export function deleteAuthCookie(
  cookies: HttpContext["cookies"],
  cfg: NormalizedCookieConfig,
): void {
  cookies.delete(cfg.name, buildCookieDeleteOptions(cfg.options));
}

export function buildWwwAuthenticateHeader(error: AuthUnauthenticatedError): string {
  const safeRealm = error.realm.replace(/"/g, "");
  if (error.reason === "not_logged_in") return `Bearer realm="${safeRealm}"`;
  return `Bearer realm="${safeRealm}", error="invalid_token", error_description="${error.reason}"`;
}

/** 将 `@sunxjs/auth` 领域异常映射为标准 `@sunxjs/http` `HttpError`（401 / 403 / 503）。 */
export function authErrorToHttp(
  error: unknown,
  options: { readonly wwwAuthenticate?: boolean } = {},
): HttpError | undefined {
  if (error instanceof AuthUnauthenticatedError) {
    const includeHeader = options.wwwAuthenticate ?? true;
    return new UnauthorizedError(error.message, {
      cause: error,
      ...(includeHeader
        ? { headers: { "www-authenticate": buildWwwAuthenticateHeader(error) } }
        : {}),
      details: { realm: error.realm, reason: error.reason },
    });
  }

  if (error instanceof AuthForbiddenError) {
    return new ForbiddenError(error.message, {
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
    return new ServiceUnavailableError("Authentication service temporarily unavailable.", {
      cause: error,
      expose: false,
    });
  }

  return undefined;
}

/** 从当前 `HttpContext` 读取已认证会话（多账号体系请传入对应的 `auth` 定义）。 */
export function getHttpSession(ctx: HttpContext): AuthSession | undefined;
export function getHttpSession<TDef extends AuthDefinition<any>>(
  ctx: HttpContext,
  auth: TDef,
): SessionOf<TDef> | undefined;
export function getHttpSession(ctx: HttpContext, realm: string): AuthSession | undefined;
export function getHttpSession(
  ctx: HttpContext,
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> | undefined {
  const key =
    authOrRealm === undefined
      ? LAST_HTTP_SESSION_KEY
      : REALM_HTTP_STATE_KEYS.get(
          typeof authOrRealm === "string" ? authOrRealm : authOrRealm.realm,
        );
  if (!key) return undefined;
  return typeof ctx.get === "function"
    ? ctx.get(key)
    : (ctx.state.get(key) as AuthSession<any> | undefined);
}

/** 读取当前 `HttpContext` 已认证会话；未认证时抛出 401 `UnauthorizedError`。 */
export function requireHttpSession(ctx: HttpContext): AuthSession;
export function requireHttpSession<TDef extends AuthDefinition<any>>(
  ctx: HttpContext,
  auth: TDef,
): SessionOf<TDef>;
export function requireHttpSession(ctx: HttpContext, realm: string): AuthSession;
export function requireHttpSession(
  ctx: HttpContext,
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> {
  const session =
    authOrRealm === undefined
      ? getHttpSession(ctx)
      : typeof authOrRealm === "string"
        ? getHttpSession(ctx, authOrRealm)
        : getHttpSession(ctx, authOrRealm);
  if (session !== undefined) return session;
  const realm =
    authOrRealm === undefined
      ? "default"
      : typeof authOrRealm === "string"
        ? authOrRealm
        : authOrRealm.realm;
  throw authErrorToHttp(new AuthUnauthenticatedError("not_logged_in", { realm }))!;
}

export function setHttpSession(ctx: HttpContext, session: AuthSession<any>): void {
  const realmKey = getRealmHttpStateKey(session.realm);
  if (typeof ctx.set === "function") {
    ctx.set(realmKey, session);
    ctx.set(LAST_HTTP_SESSION_KEY, session);
  } else {
    ctx.state.set(realmKey, session);
    ctx.state.set(LAST_HTTP_SESSION_KEY, session);
  }
}
