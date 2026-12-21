import {
  createToken,
  defineModule,
  Injectable,
  type DynamicModule,
  type ModuleInput,
  type TypedToken,
} from "@sunxjs/core";
import {
  createMetadataKey,
  createStateKey,
  ForbiddenError,
  HttpError,
  ServiceUnavailableError,
  SetMetadata,
  UnauthorizedError,
  type CookieOptions,
  type CookieSecret,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type MetadataKey,
  type RouteInfo,
  type StateKey,
  type UpgradeContext,
} from "@sunxjs/http";
import { runWithAuthContext } from "./context.ts";
import type { AuthSchema, AuthSession } from "./contracts.ts";
import type { AuthDefinition, SessionOf } from "./define-auth.ts";
import {
  AuthClosedError,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthStoreError,
  AuthUnauthenticatedError,
} from "./errors.ts";
import { definePolicy, type AuthCheckMode, type AuthPolicy } from "./rbac.ts";
import { AuthService, type LoginOptions, type LoginResult } from "./service.ts";

/** 支持的 HTTP 令牌提取来源；出于安全考虑，`"query"` 默认关闭且必须显式开启。 */
export type HttpTokenSource = "header" | "cookie" | "query";

export interface HttpAuthCookieConfig {
  /** Cookie 名称；默认 `"sunx_token"`（非 default realm 时默认 `"sunx_<realm>_token"`）。 */
  readonly name?: string;
  /** 可选 HMAC-SHA256 签名密钥（支持密钥轮换数组），委托给 `@sunxjs/http` `CookieJar.setSigned` / `getSigned`。 */
  readonly secret?: CookieSecret;
  /** 写入 Cookie 的属性（默认安全合并 `{ httpOnly: true, sameSite: "lax", path: "/" }`）。 */
  readonly options?: CookieOptions;
  /** 当 Cookie 令牌无效/过期/被踢/被顶返回 401 时，是否自动清理该 Cookie，默认 `true`。 */
  readonly clearOnUnauthorized?: boolean;
  /** 当滑动续期生效且令牌来自 Cookie 时，是否同步刷新浏览器 Cookie，默认 `true`。 */
  readonly refreshOnRenew?: boolean;
}

export interface HttpAuthOptions {
  /**
   * 令牌提取来源优先级列表。
   * - 未配置 `cookie` 时默认 `["header"]`；
   * - 配置 `cookie` 时默认 `["header", "cookie"]`；
   * - `"query"` 绝不会默认开启（防日志与 Referer 泄露），需显式包含 `"query"` 才启用。
   */
  readonly sources?: readonly HttpTokenSource[];
  /** 读取令牌的 HTTP 请求头名称，默认 `"authorization"`。 */
  readonly header?: string;
  /** 认证方案前缀，默认 `"Bearer"`（大小写不敏感）；设为 `null` 或 `""` 时直接读取完整请求头值。 */
  readonly scheme?: string | null;
  /** Cookie 载体配置：`true` 使用默认名，字符串指定 Cookie 名，或传完整配置对象。 */
  readonly cookie?: boolean | string | HttpAuthCookieConfig;
  /** 当 `sources` 显式包含 `"query"` 时读取的查询参数名，默认 `"token"`。 */
  readonly queryParam?: string;
  /** 是否默认保护所有未标注 `@Public()` 的路由，默认 `false`（仅保护带认证/鉴权装饰器的路由）。 */
  readonly defaultProtected?: boolean;
  /** 在公开/未装饰路由上携带合法令牌时，是否顺带解析并挂载会话（令牌非法时不阻塞公开访问），默认 `true`。 */
  readonly resolveOptionalSession?: boolean;
  /** 跳过指定路由的认证中间件处理（如 `/health`）。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /** 返回 401 时是否附带标准 `WWW-Authenticate` 响应头，默认 `true`。 */
  readonly wwwAuthenticate?: boolean;
  /** 是否允许 `@sunxjs/http` 自动挂载 `HttpAuthMiddleware`（默认 `true`）。 */
  readonly autoMount?: boolean;
}

export interface ExtractedHttpToken {
  readonly token: string;
  readonly source: HttpTokenSource;
}

interface RoleRequirement {
  readonly roles: readonly string[];
  readonly mode: AuthCheckMode;
  readonly realm?: string;
}

interface PermissionRequirement {
  readonly permissions: readonly string[];
  readonly mode: AuthCheckMode;
  readonly orRole?: readonly string[];
  readonly realm?: string;
}

interface PolicyRequirement {
  readonly policy: AuthPolicy<AuthSession<any>, HttpContext>;
  readonly realm?: string;
}

interface RequireAuthMeta {
  readonly realm?: string;
}

export interface ResolvedHttpRouteAuth {
  readonly required: boolean;
  readonly public: boolean;
  readonly realm?: string;
  readonly roleChecks: readonly RoleRequirement[];
  readonly permissionChecks: readonly PermissionRequirement[];
  readonly policyChecks: readonly PolicyRequirement[];
}

/** 追踪所有由 `@sunxjs/auth/http` 创建的中间件及其归属 realm，用于编译期防漏挂校验。 */
const HTTP_AUTH_MIDDLEWARE_REALMS = new WeakMap<HttpMiddleware, string>();

/** 按 realm 隔离的 HttpContext 状态键缓存与最近一次会话键。 */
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

function requireAuthMiddleware(route: RouteInfo, middleware: readonly HttpMiddleware[]): void {
  const resolved = getHttpAuthRouteMetadata(route);
  if (!resolved || !resolved.required || resolved.public) return;

  const targetRealm = resolved.realm;
  const satisfied = middleware.some((mw) => {
    const mwRealm = HTTP_AUTH_MIDDLEWARE_REALMS.get(mw);
    if (mwRealm === undefined) return false;
    return targetRealm === undefined || mwRealm === targetRealm;
  });

  if (!satisfied) {
    const realmText = targetRealm ? ` for realm "${targetRealm}"` : "";
    throw new AuthConfigurationError(
      `${route.method} ${route.path} declares auth requirements${realmText} but is missing the corresponding HttpAuthMiddleware.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 独立类级与方法级 MetadataKey（互不覆盖，支持同路由叠加多个鉴权装饰器）
// ---------------------------------------------------------------------------

const AUTH_CLASS_PUBLIC_KEY: MetadataKey<boolean> = createMetadataKey(
  "sunx.auth.http.class.public",
);
const AUTH_METHOD_PUBLIC_KEY: MetadataKey<boolean> = createMetadataKey(
  "sunx.auth.http.method.public",
);

const AUTH_CLASS_REQUIRE_KEY: MetadataKey<RequireAuthMeta> = createMetadataKey(
  "sunx.auth.http.class.require",
  requireAuthMiddleware,
);
const AUTH_METHOD_REQUIRE_KEY: MetadataKey<RequireAuthMeta> = createMetadataKey(
  "sunx.auth.http.method.require",
  requireAuthMiddleware,
);

const AUTH_CLASS_ROLES_KEY: MetadataKey<RoleRequirement> = createMetadataKey(
  "sunx.auth.http.class.roles",
  requireAuthMiddleware,
);
const AUTH_METHOD_ROLES_KEY: MetadataKey<RoleRequirement> = createMetadataKey(
  "sunx.auth.http.method.roles",
  requireAuthMiddleware,
);

const AUTH_CLASS_PERMISSIONS_KEY: MetadataKey<PermissionRequirement> = createMetadataKey(
  "sunx.auth.http.class.permissions",
  requireAuthMiddleware,
);
const AUTH_METHOD_PERMISSIONS_KEY: MetadataKey<PermissionRequirement> = createMetadataKey(
  "sunx.auth.http.method.permissions",
  requireAuthMiddleware,
);

const AUTH_CLASS_POLICY_KEY: MetadataKey<PolicyRequirement> = createMetadataKey(
  "sunx.auth.http.class.policy",
  requireAuthMiddleware,
);
const AUTH_METHOD_POLICY_KEY: MetadataKey<PolicyRequirement> = createMetadataKey(
  "sunx.auth.http.method.policy",
  requireAuthMiddleware,
);

type DecoratorTargetContext = ClassDecoratorContext | ClassMethodDecoratorContext;

function toStringArray(input: string | readonly string[]): readonly string[] {
  const list = Array.isArray(input) ? [...input] : [input];
  if (list.length === 0 || list.some((v) => typeof v !== "string" || v.trim().length === 0)) {
    throw new AuthConfigurationError("Roles and permissions must be non-empty strings.");
  }
  return Object.freeze(list);
}

const CROSS_PACKAGE_AUTH_ROUTE_KEY = Symbol.for("sunx:auth:route") as MetadataKey<{
  readonly public: boolean;
  readonly realms?: readonly string[];
  readonly roles?: readonly string[];
  readonly permissions?: readonly string[];
}>;

interface MutableCrossAuthMeta {
  public: boolean;
  realms?: string[];
  roles?: string[];
  permissions?: string[];
}

const CROSS_AUTH_ACCUM = new WeakMap<object | Function, MutableCrossAuthMeta>();
const ROUTE_AUTH_CACHE = new WeakMap<RouteInfo, ResolvedHttpRouteAuth | null>();

function applyCrossAuthMeta<T>(
  target: T,
  context: DecoratorTargetContext,
  patch: {
    readonly public: boolean;
    readonly realm?: string;
    readonly roles?: readonly string[];
    readonly permissions?: readonly string[];
  },
): T {
  const keyObj = target as unknown as object | Function;
  const cur = CROSS_AUTH_ACCUM.get(keyObj) ?? { public: patch.public };
  if (!patch.public) cur.public = false;
  else if (!CROSS_AUTH_ACCUM.has(keyObj)) cur.public = true;
  if (patch.realm !== undefined) {
    const realms = (cur.realms ??= []);
    if (!realms.includes(patch.realm)) realms.push(patch.realm);
  }
  if (patch.roles !== undefined) {
    const roles = (cur.roles ??= []);
    for (const r of patch.roles) if (!roles.includes(r)) roles.push(r);
  }
  if (patch.permissions !== undefined) {
    const perms = (cur.permissions ??= []);
    for (const p of patch.permissions) if (!perms.includes(p)) perms.push(p);
  }
  CROSS_AUTH_ACCUM.set(keyObj, cur);
  const frozen = Object.freeze({
    public: cur.public,
    ...(cur.realms?.length ? { realms: Object.freeze([...cur.realms]) } : {}),
    ...(cur.roles?.length ? { roles: Object.freeze([...cur.roles]) } : {}),
    ...(cur.permissions?.length ? { permissions: Object.freeze([...cur.permissions]) } : {}),
  });
  return SetMetadata(CROSS_PACKAGE_AUTH_ROUTE_KEY, frozen)(target, context);
}

/** 声明 Controller 或端点为公开访问（可豁免类级认证装饰器或 `defaultProtected: true`）。 */
export function Public() {
  return <T>(target: T, context: DecoratorTargetContext): T => {
    const key = context.kind === "class" ? AUTH_CLASS_PUBLIC_KEY : AUTH_METHOD_PUBLIC_KEY;
    SetMetadata(key, true)(target, context);
    return applyCrossAuthMeta(target, context, { public: true });
  };
}

/** 要求访问 Controller 或端点必须已登录认证。 */
export function RequireAuth(options: { readonly realm?: string } = {}) {
  const meta: RequireAuthMeta = Object.freeze(
    options.realm === undefined ? {} : { realm: options.realm },
  );
  return <T>(target: T, context: DecoratorTargetContext): T => {
    const key = context.kind === "class" ? AUTH_CLASS_REQUIRE_KEY : AUTH_METHOD_REQUIRE_KEY;
    SetMetadata(key, meta)(target, context);
    return applyCrossAuthMeta(target, context, {
      public: false,
      ...(options.realm === undefined ? {} : { realm: options.realm }),
    });
  };
}

/** 要求访问者具备指定角色（默认 `"all"` 全部满足，支持 `mode: "any"`）。 */
export function RequireRoles<TRole extends string = string>(
  roles: TRole | readonly TRole[],
  options: { readonly mode?: AuthCheckMode; readonly realm?: string } = {},
) {
  const roleList = toStringArray(roles);
  const req: RoleRequirement = Object.freeze({
    roles: roleList,
    mode: options.mode ?? "all",
    ...(options.realm === undefined ? {} : { realm: options.realm }),
  });
  return <T>(target: T, context: DecoratorTargetContext): T => {
    const key = context.kind === "class" ? AUTH_CLASS_ROLES_KEY : AUTH_METHOD_ROLES_KEY;
    SetMetadata(key, req)(target, context);
    return applyCrossAuthMeta(target, context, {
      public: false,
      ...(options.realm === undefined ? {} : { realm: options.realm }),
      roles: roleList,
    });
  };
}

/** 要求访问者具备指定权限（支持通配符、`"all"` / `"any"` 与 `orRole` 跨角色兜底）。 */
export function RequirePermissions<
  TPermission extends string = string,
  TRole extends string = string,
>(
  permissions: TPermission | readonly TPermission[],
  options: {
    readonly mode?: AuthCheckMode;
    readonly orRole?: TRole | readonly TRole[];
    readonly realm?: string;
  } = {},
) {
  const permList = toStringArray(permissions);
  const req: PermissionRequirement = Object.freeze({
    permissions: permList,
    mode: options.mode ?? "all",
    ...(options.orRole === undefined ? {} : { orRole: toStringArray(options.orRole) }),
    ...(options.realm === undefined ? {} : { realm: options.realm }),
  });
  return <T>(target: T, context: DecoratorTargetContext): T => {
    const key = context.kind === "class" ? AUTH_CLASS_PERMISSIONS_KEY : AUTH_METHOD_PERMISSIONS_KEY;
    SetMetadata(key, req)(target, context);
    return applyCrossAuthMeta(target, context, {
      public: false,
      ...(options.realm === undefined ? {} : { realm: options.realm }),
      permissions: permList,
    });
  };
}

/** 要求通过资源/请求级 Policy 回调校验（在认证与 RBAC 校验之后执行）。 */
export function UsePolicy<TSession extends AuthSession<any> = AuthSession>(
  policy:
    | AuthPolicy<TSession, HttpContext>
    | ((session: TSession, ctx: HttpContext) => boolean | Promise<boolean>),
  options: { readonly realm?: string; readonly name?: string } = {},
) {
  const resolvedPolicy =
    typeof policy === "function"
      ? definePolicy<AuthSession<any>, HttpContext>(
          options.name ?? (policy.name || "routePolicy"),
          policy as (session: AuthSession<any>, ctx: HttpContext) => boolean | Promise<boolean>,
        )
      : (policy as AuthPolicy<AuthSession<any>, HttpContext>);

  const req: PolicyRequirement = Object.freeze({
    policy: resolvedPolicy,
    ...(options.realm === undefined ? {} : { realm: options.realm }),
  });
  return <T>(target: T, context: DecoratorTargetContext): T => {
    const key = context.kind === "class" ? AUTH_CLASS_POLICY_KEY : AUTH_METHOD_POLICY_KEY;
    return SetMetadata(key, req)(target, context);
  };
}

/**
 * 读取并合并某条 `@sunxjs/http` 路由上生效的类级与方法级认证/鉴权元数据（结果按 `RouteInfo` 引用 WeakMap 缓存）。
 */
export function getHttpAuthRouteMetadata(route: RouteInfo): ResolvedHttpRouteAuth | undefined {
  if (ROUTE_AUTH_CACHE.has(route)) {
    return ROUTE_AUTH_CACHE.get(route) ?? undefined;
  }
  const computed = computeHttpAuthRouteMetadata(route);
  ROUTE_AUTH_CACHE.set(route, computed ?? null);
  return computed;
}

function computeHttpAuthRouteMetadata(route: RouteInfo): ResolvedHttpRouteAuth | undefined {
  const meta = route.metadata;
  const classPublic = meta.get(AUTH_CLASS_PUBLIC_KEY) === true;
  const methodPublic = meta.get(AUTH_METHOD_PUBLIC_KEY) === true;

  const classRequire = meta.get(AUTH_CLASS_REQUIRE_KEY);
  const methodRequire = meta.get(AUTH_METHOD_REQUIRE_KEY);
  const classRoles = meta.get(AUTH_CLASS_ROLES_KEY);
  const methodRoles = meta.get(AUTH_METHOD_ROLES_KEY);
  const classPerms = meta.get(AUTH_CLASS_PERMISSIONS_KEY);
  const methodPerms = meta.get(AUTH_METHOD_PERMISSIONS_KEY);
  const classPolicy = meta.get(AUTH_CLASS_POLICY_KEY);
  const methodPolicy = meta.get(AUTH_METHOD_POLICY_KEY);

  const hasMethodAuth =
    methodRequire !== undefined ||
    methodRoles !== undefined ||
    methodPerms !== undefined ||
    methodPolicy !== undefined;
  const hasClassAuth =
    classRequire !== undefined ||
    classRoles !== undefined ||
    classPerms !== undefined ||
    classPolicy !== undefined;

  if (methodPublic && !hasMethodAuth) {
    return Object.freeze({
      required: false,
      public: true,
      roleChecks: Object.freeze([]),
      permissionChecks: Object.freeze([]),
      policyChecks: Object.freeze([]),
    });
  }

  if (!hasMethodAuth && !hasClassAuth) {
    if (classPublic) {
      return Object.freeze({
        required: false,
        public: true,
        roleChecks: Object.freeze([]),
        permissionChecks: Object.freeze([]),
        policyChecks: Object.freeze([]),
      });
    }
    return undefined;
  }

  const methodRealm =
    methodRequire?.realm ?? methodRoles?.realm ?? methodPerms?.realm ?? methodPolicy?.realm;
  const classRealm =
    classRequire?.realm ?? classRoles?.realm ?? classPerms?.realm ?? classPolicy?.realm;
  const realm = methodRealm ?? classRealm;

  // 若方法级显式切换到不同的 realm，仅应用方法级规则，避免跨 realm 规则叠加误拦截。
  const includeClass =
    hasClassAuth &&
    (methodRealm === undefined || classRealm === undefined || methodRealm === classRealm);

  const roleChecks: RoleRequirement[] = [];
  const permissionChecks: PermissionRequirement[] = [];
  const policyChecks: PolicyRequirement[] = [];

  if (includeClass) {
    if (classRoles) roleChecks.push(classRoles);
    if (classPerms) permissionChecks.push(classPerms);
    if (classPolicy) policyChecks.push(classPolicy);
  }
  if (methodRoles) roleChecks.push(methodRoles);
  if (methodPerms) permissionChecks.push(methodPerms);
  if (methodPolicy) policyChecks.push(methodPolicy);

  return Object.freeze({
    required: true,
    public: false,
    ...(realm === undefined ? {} : { realm }),
    roleChecks: Object.freeze(roleChecks),
    permissionChecks: Object.freeze(permissionChecks),
    policyChecks: Object.freeze(policyChecks),
  });
}

// ---------------------------------------------------------------------------
// Token 提取、Cookie 载体与错误映射
// ---------------------------------------------------------------------------

interface NormalizedCookieConfig {
  readonly name: string;
  readonly secret?: CookieSecret;
  readonly options: CookieOptions;
  readonly clearOnUnauthorized: boolean;
  readonly refreshOnRenew: boolean;
}

function normalizeCookieConfig(
  cookie: HttpAuthOptions["cookie"],
  realm: string,
): NormalizedCookieConfig | undefined {
  if (cookie === undefined || cookie === false) return undefined;
  const defaultName = realm === "default" ? "sunx_token" : `sunx_${realm}_token`;
  const defaultOptions: CookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  };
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
  if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) {
    return undefined;
  }
  const token = trimmed.slice(prefix.length).trim();
  return token.length > 0 ? token : undefined;
}

function extractHttpTokenWithConfig(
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

/**
 * 按配置的优先级从 HTTP 请求中提取认证令牌。
 * 默认不读取 URL Query 参数，仅在 `options.sources` 显式包含 `"query"` 时提取。
 */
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

function writeAuthCookie(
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

function deleteAuthCookie(cookies: HttpContext["cookies"], cfg: NormalizedCookieConfig): void {
  cookies.delete(cfg.name, buildCookieDeleteOptions(cfg.options));
}

function buildWwwAuthenticateHeader(error: AuthUnauthenticatedError): string {
  const safeRealm = error.realm.replace(/"/g, "");
  if (error.reason === "not_logged_in") {
    return `Bearer realm="${safeRealm}"`;
  }
  return `Bearer realm="${safeRealm}", error="invalid_token", error_description="${error.reason}"`;
}

/**
 * 将 `@sunxjs/auth` 领域异常映射为标准 `@sunxjs/http` `HttpError`（401 / 403 / 503），
 * 保留结构化 `details`（如 `reason: "kicked" | "replaced" | "inactive"`）。
 */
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
      details: {
        realm: error.realm,
        reason: error.reason,
      },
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

// ---------------------------------------------------------------------------
// HttpContext 会话读取器
// ---------------------------------------------------------------------------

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

/** 读取当前 `HttpContext` 已认证会话；未认证时抛出 401 `UnauthorizedError`（`SXA13002`）。 */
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

function setHttpSession(ctx: HttpContext, session: AuthSession<any>): void {
  const realmKey = getRealmHttpStateKey(session.realm);
  if (typeof ctx.set === "function") {
    ctx.set(realmKey, session);
    ctx.set(LAST_HTTP_SESSION_KEY, session);
  } else {
    ctx.state.set(realmKey, session);
    ctx.state.set(LAST_HTTP_SESSION_KEY, session);
  }
}

// ---------------------------------------------------------------------------
// 核心 HTTP 认证中间件（支持函数式与 DI 类注册两种用法）
// ---------------------------------------------------------------------------

/** `HttpAuthMiddleware` 默认选项 DI Token（由 `HttpAuthModule.forRoot()` 自动注册）。 */
export const HTTP_AUTH_OPTIONS = createToken<HttpAuthOptions>("sunx:auth:http:options");

const REALM_MIDDLEWARE_TOKENS = new WeakMap<
  TypedToken<AuthService<any>>,
  TypedToken<HttpMiddleware>
>();

/** 为指定 `AuthDefinition` 获取唯一且稳定的 HTTP 中间件 DI Token。 */
export function getHttpAuthMiddlewareToken<TSchema extends AuthSchema>(
  auth: AuthDefinition<TSchema>,
): TypedToken<HttpMiddleware> {
  let token = REALM_MIDDLEWARE_TOKENS.get(auth.token as TypedToken<AuthService<any>>);
  if (!token) {
    token = createToken<HttpMiddleware>(`sunx:auth:http:middleware:${auth.realm}`);
    REALM_MIDDLEWARE_TOKENS.set(auth.token as TypedToken<AuthService<any>>, token);
  }
  return token;
}

const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

@Injectable(AuthService, HTTP_AUTH_OPTIONS)
export class HttpAuthMiddleware implements HttpMiddleware {
  readonly #service: AuthService<any>;
  readonly #options: HttpAuthOptions;
  readonly #cookieCfg: NormalizedCookieConfig | undefined;
  readonly #defaultProtected: boolean;
  readonly #resolveOptionalSession: boolean;
  readonly #wwwAuthenticate: boolean;

  constructor(service: AuthService<any>, options: HttpAuthOptions = {}) {
    if (!service || !(service instanceof AuthService)) {
      throw new AuthConfigurationError("HttpAuthMiddleware requires an AuthService instance.");
    }
    if (options.autoMount !== undefined && typeof options.autoMount !== "boolean") {
      throw new AuthConfigurationError("HttpAuthOptions.autoMount must be a boolean.");
    }
    this.#service = service;
    this.#options = options;
    this.#cookieCfg = normalizeCookieConfig(options.cookie, service.realm);
    this.#defaultProtected = options.defaultProtected ?? false;
    this.#resolveOptionalSession = options.resolveOptionalSession ?? true;
    this.#wwwAuthenticate = options.wwwAuthenticate ?? true;
    HTTP_AUTH_MIDDLEWARE_REALMS.set(this, service.realm);
    if (options.autoMount === false) {
      Object.defineProperty(this, AUTO_MIDDLEWARE, {
        value: { enabled: false, order: 100 },
        enumerable: false,
      });
    }
  }

  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    if (this.#options.skip && this.#options.skip(ctx)) {
      return next();
    }

    const routeAuth = ctx.route ? getHttpAuthRouteMetadata(ctx.route) : undefined;
    // 多账号体系共存：若路由显式标注属于其他 realm，则本中间件不对其强制拦截。
    const belongsToOtherRealm =
      routeAuth?.realm !== undefined && routeAuth.realm !== this.#service.realm;
    const isRequired =
      !belongsToOtherRealm &&
      (routeAuth?.public === true ? false : routeAuth?.required === true || this.#defaultProtected);

    const extracted = extractHttpTokenWithConfig(ctx, this.#options, this.#cookieCfg);

    if (!isRequired) {
      if (!extracted || !this.#resolveOptionalSession) {
        return next();
      }
      const result = await this.#service.authenticate(extracted.token);
      if (!result.ok) {
        if (
          extracted.source === "cookie" &&
          this.#cookieCfg &&
          this.#cookieCfg.clearOnUnauthorized
        ) {
          deleteAuthCookie(ctx.cookies, this.#cookieCfg);
        }
        return next();
      }
      setHttpSession(ctx, result.session);
      if (
        result.renewed &&
        extracted.source === "cookie" &&
        this.#cookieCfg &&
        this.#cookieCfg.refreshOnRenew
      ) {
        writeAuthCookie(
          ctx.cookies,
          this.#cookieCfg,
          extracted.token,
          Math.max(1000, result.session.expiresAt - Date.now()),
        );
      }
      return runWithAuthContext(result.session, () => next());
    }

    // 受保护路由：必须通过认证与全部声明的 RBAC / Policy 校验
    if (!extracted) {
      throw authErrorToHttp(
        new AuthUnauthenticatedError("not_logged_in", { realm: this.#service.realm }),
        { wwwAuthenticate: this.#wwwAuthenticate },
      )!;
    }

    let verified;
    try {
      verified = await this.#service.verifyDetailed(extracted.token);
    } catch (error) {
      if (
        error instanceof AuthUnauthenticatedError &&
        extracted.source === "cookie" &&
        this.#cookieCfg &&
        this.#cookieCfg.clearOnUnauthorized
      ) {
        deleteAuthCookie(ctx.cookies, this.#cookieCfg);
      }
      const mapped = authErrorToHttp(error, { wwwAuthenticate: this.#wwwAuthenticate });
      if (mapped) throw mapped;
      throw error;
    }

    const { session, renewed } = verified;
    setHttpSession(ctx, session);

    if (
      renewed &&
      extracted.source === "cookie" &&
      this.#cookieCfg &&
      this.#cookieCfg.refreshOnRenew
    ) {
      writeAuthCookie(
        ctx.cookies,
        this.#cookieCfg,
        extracted.token,
        Math.max(1000, session.expiresAt - Date.now()),
      );
    }

    try {
      if (routeAuth) {
        for (const check of routeAuth.roleChecks) {
          await this.#service.requireRoles(session, check.roles, { mode: check.mode });
        }
        for (const check of routeAuth.permissionChecks) {
          await this.#service.requirePermissions(session, check.permissions, {
            mode: check.mode,
            ...(check.orRole === undefined ? {} : { orRole: check.orRole }),
          });
        }
        for (const check of routeAuth.policyChecks) {
          await this.#service.authorize(session, check.policy, ctx);
        }
      }
    } catch (error) {
      const mapped = authErrorToHttp(error, { wwwAuthenticate: this.#wwwAuthenticate });
      if (mapped) throw mapped;
      throw error;
    }

    return runWithAuthContext(session, () => next());
  }
}

Object.defineProperty(HttpAuthMiddleware, AUTO_MIDDLEWARE, {
  value: { enabled: true, order: 100 },
  enumerable: false,
});

/** 创建独立 HTTP 认证中间件实例（适合函数式或 `HttpModule.forRootAsync` 装配）。 */
export function httpAuth<TSchema extends AuthSchema>(
  service: AuthService<TSchema>,
  options: HttpAuthOptions = {},
): HttpMiddleware {
  return new HttpAuthMiddleware(service, options);
}

const HTTP_AUTH_BASE_MODULE = defineModule({ name: "HttpAuthModule" });

export interface HttpAuthModuleOptions extends HttpAuthOptions {
  /** 导入导出目标 `AuthService` 或 `auth.token` 的 `AuthModule`（满足 `@sunxjs/core` 严格模块边界）。 */
  readonly imports?: readonly ModuleInput[];
}

/**
 * `@sunxjs/auth/http` Core DI 模块：
 * - 单体系通过 `HttpAuthModule.forRoot({ imports: [authMod], ... })` 导出 `HttpAuthMiddleware`，
 *   可直接传入 `HttpModule.forRoot({ middleware: [HttpAuthMiddleware] })`；
 * - 多账号体系通过 `HttpAuthModule.forRealm(userAuth, { imports: [userAuthMod], ... })` 导出 `userHttp.middlewareToken`，
 *   以 `useClass: HttpAuthMiddleware` 注册，使 `@sunxjs/http` 自动推断所属模块。
 */
export class HttpAuthModule {
  static forRoot(options: HttpAuthModuleOptions = {}): DynamicModule {
    if (options.autoMount !== undefined && typeof options.autoMount !== "boolean") {
      throw new AuthConfigurationError("HttpAuthModule.forRoot() autoMount must be a boolean.");
    }
    const { imports, ...httpOptions } = options;
    return {
      module: HTTP_AUTH_BASE_MODULE,
      rootToken: HttpAuthMiddleware,
      ...(imports === undefined ? {} : { imports: [...imports] }),
      providers: [{ provide: HTTP_AUTH_OPTIONS, useValue: httpOptions }, HttpAuthMiddleware],
      exports: [HttpAuthMiddleware],
    };
  }

  static forRealm<TSchema extends AuthSchema>(
    auth: AuthDefinition<TSchema>,
    options: HttpAuthModuleOptions = {},
  ): DynamicModule {
    if (!auth || typeof auth !== "object" || !auth.token) {
      throw new AuthConfigurationError(
        "HttpAuthModule.forRealm requires an AuthDefinition created by defineAuth().",
      );
    }
    if (options.autoMount !== undefined && typeof options.autoMount !== "boolean") {
      throw new AuthConfigurationError("HttpAuthModule.forRealm() autoMount must be a boolean.");
    }
    const { imports, ...httpOptions } = options;
    const middlewareToken = getHttpAuthMiddlewareToken(auth);
    const optionsToken = createToken<HttpAuthOptions>(`sunx:auth:http:realm-options:${auth.realm}`);
    const base = defineModule({ name: `HttpAuthModule(${auth.realm})` });
    return {
      module: base,
      rootToken: middlewareToken,
      ...(imports === undefined ? {} : { imports: [...imports] }),
      providers: [
        { provide: optionsToken, useValue: httpOptions },
        {
          provide: middlewareToken,
          useClass: HttpAuthMiddleware,
          inject: [auth.token, optionsToken] as const,
        },
      ],
      exports: [middlewareToken],
    };
  }
}

// ---------------------------------------------------------------------------
// 强类型账号体系 HTTP 工具集（createHttpAuth）
// ---------------------------------------------------------------------------

export interface AuthenticateUpgradeOptions<TSchema extends AuthSchema> extends HttpAuthOptions {
  readonly roles?: TSchema["role"] | readonly TSchema["role"][];
  readonly roleMode?: AuthCheckMode;
  readonly permissions?: TSchema["permission"] | readonly TSchema["permission"][];
  readonly permissionMode?: AuthCheckMode;
  readonly orRole?: TSchema["role"] | readonly TSchema["role"][];
}

export interface HttpAuthUpgradeAllow<TSchema extends AuthSchema> {
  readonly allow: true;
  readonly session: AuthSession<TSchema>;
  readonly data: { readonly session: AuthSession<TSchema> };
}

export interface HttpAuthToolkit<TSchema extends AuthSchema> {
  readonly auth: AuthDefinition<TSchema>;
  readonly realm: TSchema["realm"];
  readonly options: HttpAuthOptions;
  readonly middlewareToken: TypedToken<HttpMiddleware>;
  middleware(service: AuthService<TSchema>, options?: HttpAuthOptions): HttpMiddleware;
  readonly Public: typeof Public;
  RequireAuth(): <T>(target: T, context: DecoratorTargetContext) => T;
  RequireRoles(
    roles: TSchema["role"] | readonly TSchema["role"][],
    options?: { readonly mode?: AuthCheckMode },
  ): <T>(target: T, context: DecoratorTargetContext) => T;
  RequirePermissions(
    permissions: TSchema["permission"] | readonly TSchema["permission"][],
    options?: {
      readonly mode?: AuthCheckMode;
      readonly orRole?: TSchema["role"] | readonly TSchema["role"][];
    },
  ): <T>(target: T, context: DecoratorTargetContext) => T;
  UsePolicy(
    policy:
      | AuthPolicy<AuthSession<TSchema>, HttpContext>
      | ((session: AuthSession<TSchema>, ctx: HttpContext) => boolean | Promise<boolean>),
    options?: { readonly name?: string },
  ): <T>(target: T, context: DecoratorTargetContext) => T;
  getSession(ctx: HttpContext): AuthSession<TSchema> | undefined;
  requireSession(ctx: HttpContext): AuthSession<TSchema>;
  setCookie(ctx: Pick<HttpContext, "cookies">, token: string, maxAgeMs?: number): void;
  clearCookie(ctx: Pick<HttpContext, "cookies">): void;
  login(
    ctx: Pick<HttpContext, "cookies">,
    service: AuthService<TSchema>,
    subjectId: TSchema["subjectId"],
    loginOptions?: LoginOptions<TSchema>,
  ): Promise<LoginResult<TSchema>>;
  logout(
    ctx: Pick<HttpContext, "headers" | "cookies" | "query">,
    service: AuthService<TSchema>,
  ): Promise<boolean>;
  authenticateUpgrade(
    ctx: UpgradeContext,
    service: AuthService<TSchema>,
    options?: AuthenticateUpgradeOptions<TSchema>,
  ): Promise<HttpAuthUpgradeAllow<TSchema> | Response>;
}

/**
 * 为指定 `AuthDefinition` 绑定一套全链路强类型的 HTTP 装饰器、中间件、Cookie 与 WebSocket Upgrade 工具集。
 */
export function createHttpAuth<TSchema extends AuthSchema>(
  auth: AuthDefinition<TSchema>,
  defaultOptions: HttpAuthOptions = {},
): HttpAuthToolkit<TSchema> {
  if (!auth || typeof auth !== "object" || !auth.token) {
    throw new AuthConfigurationError(
      "createHttpAuth requires an AuthDefinition created by defineAuth().",
    );
  }
  const frozenOptions = Object.freeze({ ...defaultOptions });
  const defaultCookieCfg = normalizeCookieConfig(frozenOptions.cookie, auth.realm);
  const middlewareToken = getHttpAuthMiddlewareToken(auth);

  const toolkit: HttpAuthToolkit<TSchema> = {
    auth,
    realm: auth.realm,
    options: frozenOptions,
    middlewareToken,

    middleware(service, options) {
      return httpAuth(service, options ? { ...frozenOptions, ...options } : frozenOptions);
    },

    Public,

    RequireAuth() {
      return RequireAuth({ realm: auth.realm });
    },

    RequireRoles(roles, options = {}) {
      return RequireRoles<TSchema["role"]>(roles, {
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        realm: auth.realm,
      });
    },

    RequirePermissions(permissions, options = {}) {
      return RequirePermissions<TSchema["permission"], TSchema["role"]>(permissions, {
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        ...(options.orRole === undefined ? {} : { orRole: options.orRole }),
        realm: auth.realm,
      });
    },

    UsePolicy(policy, options = {}) {
      return UsePolicy<AuthSession<TSchema>>(policy, {
        ...(options.name === undefined ? {} : { name: options.name }),
        realm: auth.realm,
      });
    },

    getSession(ctx) {
      return getHttpSession(ctx, auth);
    },

    requireSession(ctx) {
      return requireHttpSession(ctx, auth);
    },

    setCookie(ctx, token, maxAgeMs) {
      if (!defaultCookieCfg) {
        throw new AuthConfigurationError(
          `Cannot set auth cookie for realm "${auth.realm}" because cookie option is not configured.`,
        );
      }
      writeAuthCookie(ctx.cookies, defaultCookieCfg, token, maxAgeMs);
    },

    clearCookie(ctx) {
      if (!defaultCookieCfg) return;
      deleteAuthCookie(ctx.cookies, defaultCookieCfg);
    },

    async login(ctx, service, subjectId, loginOptions) {
      const result = await service.login(subjectId, loginOptions);
      if (defaultCookieCfg) {
        const maxAgeMs = Math.max(1000, result.session.expiresAt - result.session.createdAt);
        writeAuthCookie(ctx.cookies, defaultCookieCfg, result.token, maxAgeMs);
      }
      return result;
    },

    async logout(ctx, service) {
      const extracted = extractHttpToken(ctx, frozenOptions, auth.realm);
      let loggedOut = false;
      if (extracted) {
        loggedOut = await service.logoutByToken(extracted.token);
      }
      if (defaultCookieCfg) {
        deleteAuthCookie(ctx.cookies, defaultCookieCfg);
      }
      return loggedOut;
    },

    async authenticateUpgrade(ctx, service, options = {}) {
      const merged: HttpAuthOptions = { ...frozenOptions, ...options };
      const extracted = extractHttpToken(ctx, merged, auth.realm);
      if (!extracted) {
        const err = new AuthUnauthenticatedError("not_logged_in", { realm: auth.realm });
        return new Response(
          JSON.stringify({
            statusCode: 401,
            message: err.message,
            details: { realm: err.realm, reason: err.reason },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json; charset=utf-8",
              ...(merged.wwwAuthenticate === false
                ? {}
                : { "www-authenticate": buildWwwAuthenticateHeader(err) }),
            },
          },
        );
      }

      try {
        const session = await service.verify(extracted.token);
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
        return Object.freeze({
          allow: true,
          session,
          data: Object.freeze({ session }),
        });
      } catch (error) {
        const mapped = authErrorToHttp(error, { wwwAuthenticate: merged.wwwAuthenticate });
        if (mapped) {
          const headers = new Headers(mapped.headers);
          if (!headers.has("content-type")) {
            headers.set("content-type", "application/json; charset=utf-8");
          }
          return new Response(
            JSON.stringify({
              statusCode: mapped.status,
              message: mapped.expose ? mapped.message : "Service Unavailable",
              ...(mapped.details === undefined ? {} : { details: mapped.details }),
            }),
            { status: mapped.status, headers },
          );
        }
        throw error;
      }
    },
  };

  return Object.freeze(toolkit);
}
