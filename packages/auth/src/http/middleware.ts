import {
  createToken,
  defineModule,
  Injectable,
  type DynamicModule,
  type TypedToken,
} from "@sunxjs/core";
import type { HttpContext, HttpMiddleware, HttpNext, RouteInfo } from "@sunxjs/http";
import { runWithAuthContext } from "../context.ts";
import type { AuthSchema } from "../contracts.ts";
import type { AuthDefinition } from "../define-auth.ts";
import { AuthConfigurationError, AuthUnauthenticatedError } from "../errors.ts";
import { AuthService } from "../service/index.ts";
import { getHttpAuthRouteMetadata, HTTP_AUTH_MIDDLEWARE_REALMS } from "./decorators.ts";
import {
  authErrorToHttp,
  deleteAuthCookie,
  extractHttpTokenWithConfig,
  normalizeCookieConfig,
  setHttpSession,
  writeAuthCookie,
} from "./tokens.ts";
import type { HttpAuthModuleOptions, HttpAuthOptions, NormalizedCookieConfig } from "./types.ts";
import { isBoolean } from "@sunxjs/core/internal";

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
    if (options.autoMount !== undefined && !isBoolean(options.autoMount)) {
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

  /**
   * 编译期路由裁剪：
   * - 若路由明确归属其他 realm，直接跳过当前 realm 的中间件；
   * - 若关闭 `resolveOptionalSession`，未受保护或标注 `@Public()` 的路由在编译期完全跳过，保留静态/快路径层级。
   */
  matchRoute(route: RouteInfo): boolean {
    const routeAuth = getHttpAuthRouteMetadata(route);
    const belongsToOtherRealm =
      routeAuth?.realm !== undefined && routeAuth.realm !== this.#service.realm;
    if (belongsToOtherRealm) return false;
    if (this.#resolveOptionalSession) return true;
    return routeAuth?.public === true
      ? false
      : routeAuth?.required === true || this.#defaultProtected;
  }

  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    if (this.#options.skip && this.#options.skip(ctx)) return next();

    const routeAuth = ctx.route ? getHttpAuthRouteMetadata(ctx.route) : undefined;
    const belongsToOtherRealm =
      routeAuth?.realm !== undefined && routeAuth.realm !== this.#service.realm;
    const isRequired =
      !belongsToOtherRealm &&
      (routeAuth?.public === true ? false : routeAuth?.required === true || this.#defaultProtected);

    const extracted = extractHttpTokenWithConfig(ctx, this.#options, this.#cookieCfg);

    if (!isRequired) {
      if (!extracted || !this.#resolveOptionalSession) return next();
      const result = await this.#service.authenticate(extracted.token);
      if (!result.ok) {
        if (extracted.source === "cookie" && this.#cookieCfg?.clearOnUnauthorized) {
          deleteAuthCookie(ctx.cookies, this.#cookieCfg);
        }
        return next();
      }
      setHttpSession(ctx, result.session);
      if (result.renewed && extracted.source === "cookie" && this.#cookieCfg?.refreshOnRenew) {
        writeAuthCookie(
          ctx.cookies,
          this.#cookieCfg,
          extracted.token,
          Math.max(1000, result.session.expiresAt - Date.now()),
        );
      }
      return runWithAuthContext(result.session, () => next());
    }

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
        this.#cookieCfg?.clearOnUnauthorized
      ) {
        deleteAuthCookie(ctx.cookies, this.#cookieCfg);
      }
      const mapped = authErrorToHttp(error, { wwwAuthenticate: this.#wwwAuthenticate });
      if (mapped) throw mapped;
      throw error;
    }

    const { session, renewed } = verified;
    setHttpSession(ctx, session);

    if (renewed && extracted.source === "cookie" && this.#cookieCfg?.refreshOnRenew) {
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

/** 创建独立 HTTP 认证中间件实例。 */
export function httpAuth<TSchema extends AuthSchema>(
  service: AuthService<TSchema>,
  options: HttpAuthOptions = {},
): HttpMiddleware {
  return new HttpAuthMiddleware(service, options);
}

const HTTP_AUTH_BASE_MODULE = defineModule({ name: "HttpAuthModule" });

/** `@sunxjs/auth/http` Core DI 模块。 */
export class HttpAuthModule {
  static forRoot(options: HttpAuthModuleOptions = {}): DynamicModule {
    if (options.autoMount !== undefined && !isBoolean(options.autoMount)) {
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
    if (options.autoMount !== undefined && !isBoolean(options.autoMount)) {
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
