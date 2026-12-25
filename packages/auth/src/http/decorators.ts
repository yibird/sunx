import {
  createMetadataKey,
  SetMetadata,
  type HttpContext,
  type RegisteredMiddleware,
  type MetadataKey,
  type RouteInfo,
} from "@sunxjs/http";
import type { AuthSession } from "../contracts.ts";
import { AuthConfigurationError } from "../errors.ts";
import { definePolicy, type AuthCheckMode, type AuthPolicy } from "../rbac.ts";
import type {
  DecoratorTargetContext,
  PermissionRequirement,
  PolicyRequirement,
  RequireAuthMeta,
  ResolvedHttpRouteAuth,
  RoleRequirement,
} from "./types.ts";
import { isArray, isFunc, isString } from "@sunxjs/core/internal";

/** 追踪所有由 `@sunxjs/auth/http` 创建的中间件及其归属 realm，用于编译期防漏挂校验。 */
export const HTTP_AUTH_MIDDLEWARE_REALMS = new WeakMap<RegisteredMiddleware, string>();

function requireAuthMiddleware(
  route: RouteInfo,
  middleware: readonly RegisteredMiddleware[],
): void {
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

function toStringArray(input: string | readonly string[]): readonly string[] {
  const list = isArray(input) ? [...input] : [input];
  if (list.length === 0 || list.some((v) => !isString(v) || v.trim().length === 0)) {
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
  const resolvedPolicy = isFunc(policy)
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

/** 读取并合并某条 `@sunxjs/http` 路由上生效的类级与方法级认证/鉴权元数据（结果 WeakMap 缓存）。 */
export function getHttpAuthRouteMetadata(route: RouteInfo): ResolvedHttpRouteAuth | undefined {
  if (ROUTE_AUTH_CACHE.has(route)) return ROUTE_AUTH_CACHE.get(route) ?? undefined;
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
