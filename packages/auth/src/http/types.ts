import type { ModuleInput, TypedToken } from "@sunxjs/core";
import type {
  CookieOptions,
  CookieSecret,
  HttpContext,
  HttpMiddleware,
  UpgradeContext,
} from "@sunxjs/http";
import type { AuthSchema, AuthSession } from "../contracts.ts";
import type { AuthDefinition } from "../define-auth.ts";
import type { AuthCheckMode, AuthPolicy } from "../rbac.ts";
import type { AuthService, LoginOptions, LoginResult } from "../service/index.ts";

/** 支持的 HTTP 令牌提取来源；出于安全考虑，`"query"` 默认关闭且必须显式开启。 */
export type HttpTokenSource = "header" | "cookie" | "query";

export interface HttpAuthCookieConfig {
  readonly name?: string;
  readonly secret?: CookieSecret;
  readonly options?: CookieOptions;
  readonly clearOnUnauthorized?: boolean;
  readonly refreshOnRenew?: boolean;
}

export interface HttpAuthOptions {
  readonly sources?: readonly HttpTokenSource[];
  readonly header?: string;
  readonly scheme?: string | null;
  readonly cookie?: boolean | string | HttpAuthCookieConfig;
  readonly queryParam?: string;
  readonly defaultProtected?: boolean;
  readonly resolveOptionalSession?: boolean;
  readonly skip?: (ctx: HttpContext) => boolean;
  readonly wwwAuthenticate?: boolean;
  readonly autoMount?: boolean;
}

export interface ExtractedHttpToken {
  readonly token: string;
  readonly source: HttpTokenSource;
}

export interface RoleRequirement {
  readonly roles: readonly string[];
  readonly mode: AuthCheckMode;
  readonly realm?: string;
}

export interface PermissionRequirement {
  readonly permissions: readonly string[];
  readonly mode: AuthCheckMode;
  readonly orRole?: readonly string[];
  readonly realm?: string;
}

export interface PolicyRequirement {
  readonly policy: AuthPolicy<AuthSession<any>, HttpContext>;
  readonly realm?: string;
}

export interface RequireAuthMeta {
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

export interface NormalizedCookieConfig {
  readonly name: string;
  readonly secret?: CookieSecret;
  readonly options: CookieOptions;
  readonly clearOnUnauthorized: boolean;
  readonly refreshOnRenew: boolean;
}

export type DecoratorTargetContext = ClassDecoratorContext | ClassMethodDecoratorContext;

export interface HttpAuthModuleOptions extends HttpAuthOptions {
  readonly imports?: readonly ModuleInput[];
}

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
  readonly Public: () => <T>(target: T, context: DecoratorTargetContext) => T;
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
