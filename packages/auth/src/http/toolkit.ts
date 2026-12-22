import type { AuthSchema, AuthSession } from "../contracts.ts";
import type { AuthDefinition } from "../define-auth.ts";
import { AuthConfigurationError, AuthUnauthenticatedError } from "../errors.ts";
import { Public, RequireAuth, RequirePermissions, RequireRoles, UsePolicy } from "./decorators.ts";
import { getHttpAuthMiddlewareToken, httpAuth } from "./middleware.ts";
import {
  authErrorToHttp,
  buildWwwAuthenticateHeader,
  deleteAuthCookie,
  extractHttpToken,
  getHttpSession,
  normalizeCookieConfig,
  requireHttpSession,
  writeAuthCookie,
} from "./tokens.ts";
import type { HttpAuthOptions, HttpAuthToolkit } from "./types.ts";

/** 为指定 `AuthDefinition` 绑定一套全链路强类型的 HTTP 装饰器、中间件、Cookie 与 WebSocket Upgrade 工具集。 */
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
      if (extracted) loggedOut = await service.logoutByToken(extracted.token);
      if (defaultCookieCfg) deleteAuthCookie(ctx.cookies, defaultCookieCfg);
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
        return Object.freeze({ allow: true, session, data: Object.freeze({ session }) });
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
