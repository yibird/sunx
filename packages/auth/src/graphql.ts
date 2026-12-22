import type {
  GqlExecutionContext,
  GraphQLGuardLike,
  GraphQLInterceptorLike,
} from "@sunxjs/graphql";
import { getCurrentSession, runWithAuthContext } from "./context.ts";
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
import { AuthService } from "./service/index.ts";

const LAST_GRAPHQL_SESSION_KEY = Symbol.for("sunx.auth.graphql.session");
const REALM_GRAPHQL_STATE_KEYS = new Map<string, symbol>();

function getRealmGraphQLStateKey(realm: string): symbol {
  let key = REALM_GRAPHQL_STATE_KEYS.get(realm);
  if (!key) {
    key = Symbol.for(`sunx.auth.graphql.session.${realm}`);
    REALM_GRAPHQL_STATE_KEYS.set(realm, key);
  }
  return key;
}

export interface GraphQLAuthOptions<TSchema extends AuthSchema = AuthSchema> {
  /** 用于校验令牌与执行 RBAC / Policy 的 `AuthService` 实例（仅依赖外层 ALS 会话且无 RBAC 校验时可省略）。 */
  readonly service?: AuthService<TSchema>;
  /** 按执行上下文动态解析 `AuthService`（如从 `context.http?.scope` 或 `context.context?.extra` 读取）。 */
  readonly resolveService?: (context: GqlExecutionContext) => AuthService<TSchema> | undefined;
  /** 提取令牌的请求头名称，默认 `"authorization"`。 */
  readonly header?: string;
  /** 认证方案前缀，默认 `"Bearer"`（大小写不敏感）；设为 `null` 或 `""` 直接读取整头。 */
  readonly scheme?: string | null;
  /** 可选 Cookie 名称（请求头无令牌时回退解析 `Cookie` 头）。 */
  readonly cookieName?: string;
  /** 可选 HMAC-SHA256 签名密钥（支持密钥轮换数组），兼容 `@sunxjs/http` `CookieJar` 格式 `s:<value>.<mac>`。 */
  readonly cookieSecret?: string | readonly string[];
  /** 是否允许匿名访问（若携带有效令牌仍会解析并挂载会话），默认 `false`。 */
  readonly public?: boolean;
  /** 要求具备的角色列表。 */
  readonly roles?: TSchema["role"] | readonly TSchema["role"][];
  readonly roleMode?: AuthCheckMode;
  /** 要求具备的权限列表（支持通配符与 `orRole` 跨角色兜底）。 */
  readonly permissions?: TSchema["permission"] | readonly TSchema["permission"][];
  readonly permissionMode?: AuthCheckMode;
  readonly orRole?: TSchema["role"] | readonly TSchema["role"][];
  /** 资源级策略校验。 */
  readonly policy?:
    | AuthPolicy<AuthSession<TSchema>, GqlExecutionContext>
    | ((session: AuthSession<TSchema>, ctx: GqlExecutionContext) => boolean | Promise<boolean>);
  /** `canActivate()` 遇到未认证/无权限时是否抛出带 `extensions.code` 的错误（默认 `true`）；设为 `false` 则返回 `false`。 */
  readonly throwOnDeny?: boolean;
}

export interface GraphQLAuthGuard extends GraphQLGuardLike, GraphQLInterceptorLike {
  canActivate(context: GqlExecutionContext): Promise<boolean>;
  intercept<T = unknown>(context: GqlExecutionContext, next: () => Promise<T>): Promise<T>;
}

/** 携带 GraphQL `extensions` 与 `status` 的认证/鉴权错误（零运行时依赖 `graphql` 包）。 */
class GraphQLMappedAuthError extends Error {
  readonly status: number;
  readonly extensions: Readonly<Record<string, unknown>>;

  constructor(
    message: string,
    status: number,
    extensions: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "GraphQLMappedAuthError";
    this.status = status;
    this.extensions = Object.freeze({ ...extensions, status });
  }
}

/** 将 `@sunxjs/auth` 领域异常映射为可被 `@sunxjs/graphql` `formatGraphQLError` 识别的结构化错误。 */
export function authErrorToGraphQL(error: unknown): Error | undefined {
  if (error instanceof AuthUnauthenticatedError) {
    return new GraphQLMappedAuthError(
      error.message,
      401,
      {
        code: "UNAUTHENTICATED",
        realm: error.realm,
        reason: error.reason,
      },
      error,
    );
  }
  if (error instanceof AuthForbiddenError) {
    return new GraphQLMappedAuthError(
      error.message,
      403,
      {
        code: "FORBIDDEN",
        realm: error.realm,
        reason: error.reason,
        ...(error.missingRoles === undefined ? {} : { missingRoles: error.missingRoles }),
        ...(error.missingPermissions === undefined
          ? {}
          : { missingPermissions: error.missingPermissions }),
        ...(error.policyName === undefined ? {} : { policyName: error.policyName }),
      },
      error,
    );
  }
  if (error instanceof AuthStoreError || error instanceof AuthClosedError) {
    return new GraphQLMappedAuthError(
      "Authentication service temporarily unavailable.",
      503,
      { code: "SERVICE_UNAVAILABLE" },
      error,
    );
  }
  return undefined;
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
      "GraphQLAuthOptions.cookieSecret must be a non-empty string or non-empty string array.",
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

function resolveHeaders(context: GqlExecutionContext): Headers | undefined {
  const req =
    (context as unknown as { readonly request?: Request }).request ??
    context.req ??
    context.context?.req;
  if (req?.headers) return req.headers;
  return context.headers ?? context.context?.headers;
}

function extractGraphQLToken(
  context: GqlExecutionContext,
  options: GraphQLAuthOptions<any>,
  cookieSecrets: readonly string[] | undefined,
): string | undefined {
  const headers = resolveHeaders(context);
  if (!headers) return undefined;
  const headerName = options.header ?? "authorization";
  const scheme = options.scheme === undefined ? "Bearer" : options.scheme;
  const raw = headers.get(headerName);
  if (raw) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (scheme === null || scheme === "") return trimmed;
      const prefix = `${scheme} `;
      if (
        trimmed.length > prefix.length &&
        trimmed.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
      ) {
        const token = trimmed.slice(prefix.length).trim();
        if (token.length > 0) return token;
      }
    }
  }
  if (options.cookieName) {
    const rawCookie = parseCookieHeader(headers.get("cookie"), options.cookieName);
    if (rawCookie && rawCookie.length > 0) {
      const token = cookieSecrets
        ? verifySignedCookie(options.cookieName, rawCookie, cookieSecrets)
        : rawCookie;
      if (token && token.length > 0) return token;
    }
  }
  return undefined;
}

function writeGraphQLSession(context: GqlExecutionContext, session: AuthSession<any>): void {
  const realmKey = getRealmGraphQLStateKey(session.realm);
  const state = context.state as Record<PropertyKey, unknown> | undefined;
  if (state) {
    state[realmKey] = session;
    state[LAST_GRAPHQL_SESSION_KEY] = session;
  }
  context.user = session;
  const gqlCtx = context.context;
  if (gqlCtx && typeof gqlCtx === "object") {
    const ctxState = gqlCtx.state as Record<PropertyKey, unknown> | undefined;
    if (ctxState && ctxState !== state) {
      ctxState[realmKey] = session;
      ctxState[LAST_GRAPHQL_SESSION_KEY] = session;
    }
    gqlCtx.user = session;
  }
}

/** 从 GraphQL 上下文读取已认证会话。 */
export function getGraphQLSession(ctx: {
  readonly state: Record<string, unknown>;
}): AuthSession | undefined;
export function getGraphQLSession<TDef extends AuthDefinition<any>>(
  ctx: { readonly state: Record<string, unknown> },
  auth: TDef,
): SessionOf<TDef> | undefined;
export function getGraphQLSession(
  ctx: { readonly state: Record<string, unknown> },
  realm: string,
): AuthSession | undefined;
export function getGraphQLSession(
  ctx: { readonly state: Record<string, unknown> },
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> | undefined {
  const key =
    authOrRealm === undefined
      ? LAST_GRAPHQL_SESSION_KEY
      : REALM_GRAPHQL_STATE_KEYS.get(
          typeof authOrRealm === "string" ? authOrRealm : authOrRealm.realm,
        );
  if (!key || !ctx?.state) return undefined;
  return (ctx.state as Record<PropertyKey, unknown>)[key] as AuthSession<any> | undefined;
}

/** 读取 GraphQL 上下文已认证会话；缺失时抛出 401 `UNAUTHENTICATED` 错误。 */
export function requireGraphQLSession(ctx: {
  readonly state: Record<string, unknown>;
}): AuthSession;
export function requireGraphQLSession<TDef extends AuthDefinition<any>>(
  ctx: { readonly state: Record<string, unknown> },
  auth: TDef,
): SessionOf<TDef>;
export function requireGraphQLSession(
  ctx: { readonly state: Record<string, unknown> },
  realm: string,
): AuthSession;
export function requireGraphQLSession(
  ctx: { readonly state: Record<string, unknown> },
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> {
  const session =
    authOrRealm === undefined
      ? getGraphQLSession(ctx)
      : typeof authOrRealm === "string"
        ? getGraphQLSession(ctx, authOrRealm)
        : getGraphQLSession(ctx, authOrRealm);
  if (session !== undefined) return session;
  const realm =
    authOrRealm === undefined
      ? "default"
      : typeof authOrRealm === "string"
        ? authOrRealm
        : authOrRealm.realm;
  throw authErrorToGraphQL(new AuthUnauthenticatedError("not_logged_in", { realm }))!;
}

/**
 * 为指定 `AuthDefinition` 创建零第三方依赖的 GraphQL 认证与鉴权守卫/拦截器：
 * - 优先复用现有 `AsyncLocalStorage` 会话（如外层 `HttpAuthMiddleware` 已鉴权）；
 * - 否则从 GraphQL 请求头（Bearer）或 Cookie 提取令牌并通过 `AuthService` 校验；
 * - 支持角色、权限（含 `orRole`）、资源级 Policy 检查；
 * - 写入 `GraphQLContext`（`state` + `user`），并在 `intercept()` 中包裹 `runWithAuthContext`。
 */
export function createGraphQLAuth<TSchema extends AuthSchema = AuthSchema>(
  auth: AuthDefinition<TSchema>,
  options: GraphQLAuthOptions<TSchema> = {},
): GraphQLAuthGuard {
  if (!auth || typeof auth !== "object" || typeof auth.realm !== "string" || !auth.token) {
    throw new AuthConfigurationError(
      "createGraphQLAuth requires an AuthDefinition created by defineAuth().",
    );
  }
  const cookieSecrets = normalizeCookieSecrets(options.cookieSecret);
  const isPublic = options.public === true;
  const throwOnDeny = options.throwOnDeny ?? true;
  const needsRbac =
    options.roles !== undefined ||
    options.permissions !== undefined ||
    options.policy !== undefined;

  const getService = (context: GqlExecutionContext): AuthService<TSchema> | undefined =>
    options.service ?? options.resolveService?.(context);

  const authenticateAndAuthorize = async (
    context: GqlExecutionContext,
  ): Promise<AuthSession<TSchema> | undefined> => {
    let session = getCurrentSession(auth) as AuthSession<TSchema> | undefined;
    const service = getService(context);

    if (session === undefined) {
      const token = extractGraphQLToken(context, options, cookieSecrets);
      if (token === undefined) {
        if (isPublic) return undefined;
        throw new AuthUnauthenticatedError("not_logged_in", { realm: auth.realm });
      }
      if (!service || !(service instanceof AuthService)) {
        throw new AuthConfigurationError(
          `createGraphQLAuth("${auth.realm}") requires an AuthService via options.service or options.resolveService to verify tokens.`,
        );
      }
      if (isPublic) {
        const result = await service.authenticate(token);
        if (!result.ok) return undefined;
        session = result.session;
      } else {
        session = await service.verify(token);
      }
    }

    if (needsRbac) {
      if (!service || !(service instanceof AuthService)) {
        throw new AuthConfigurationError(
          `createGraphQLAuth("${auth.realm}") requires an AuthService via options.service or options.resolveService to enforce roles/permissions/policy.`,
        );
      }
      if (options.roles !== undefined) {
        await service.requireRoles(session, options.roles, {
          ...(options.roleMode === undefined ? {} : { mode: options.roleMode }),
        });
      }
      if (options.permissions !== undefined) {
        await service.requirePermissions(session, options.permissions, {
          ...(options.permissionMode === undefined ? {} : { mode: options.permissionMode }),
          ...(options.orRole === undefined ? {} : { orRole: options.orRole }),
        });
      }
      if (options.policy !== undefined) {
        await service.authorize(session, options.policy, context);
      }
    }

    writeGraphQLSession(context, session);
    return session;
  };

  return {
    async canActivate(context: GqlExecutionContext): Promise<boolean> {
      try {
        await authenticateAndAuthorize(context);
        return true;
      } catch (error) {
        if (error instanceof AuthUnauthenticatedError || error instanceof AuthForbiddenError) {
          if (!throwOnDeny) return false;
        }
        const mapped = authErrorToGraphQL(error);
        if (mapped) throw mapped;
        throw error;
      }
    },

    async intercept<T = unknown>(context: GqlExecutionContext, next: () => Promise<T>): Promise<T> {
      let session: AuthSession<TSchema> | undefined;
      try {
        session = await authenticateAndAuthorize(context);
      } catch (error) {
        const mapped = authErrorToGraphQL(error);
        if (mapped) throw mapped;
        throw error;
      }
      if (session !== undefined) {
        return runWithAuthContext(session, () => next());
      }
      return next();
    },
  };
}
