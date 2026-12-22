import { describe, expect, it } from "bun:test";
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";
import {
  AuthConfigurationError,
  AuthModule,
  AuthService,
  createAuthService,
  defineAuth,
  getCurrentSession,
  runWithAuthContext,
  type AuthObserver,
} from "../index.ts";
import {
  authErrorToGraphQL,
  createGraphQLAuth,
  getGraphQLSession,
  requireGraphQLSession,
} from "../src/graphql.ts";
import { HttpAuthMiddleware, HttpAuthModule, RequireAuth } from "../src/http/index.ts";

const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

const appAuth = defineAuth({
  realm: "app",
  roles: ["admin", "member"] as const,
  permissions: ["post:read", "post:write"] as const,
  devices: ["web"] as const,
}).withData<{ name: string }>();

function makeGqlExecCtx(headers?: Bun.HeadersInit) {
  const req = new Request("http://sunx.test/graphql", { headers });
  const state: Record<string, unknown> = {};
  const context: any = {
    req,
    headers: req.headers,
    state,
    signal: req.signal,
    loader: () => {
      throw new Error("unused");
    },
  };
  return {
    req,
    headers: req.headers,
    state,
    signal: req.signal,
    parent: undefined,
    args: {},
    context,
    info: {},
    route: { path: "Query.secret", method: "QUERY" as const, metadata: new Map() },
  };
}

describe("@sunxjs/auth Stage 1 upgrades & ./graphql", () => {
  it("supports global on AuthModule and autoMount on HttpAuthModule", async () => {
    expect(AuthModule.forRoot().global).toBeUndefined();
    expect(AuthModule.forRoot({ global: true }).global).toBe(true);
    expect(AuthModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
    expect(() => AuthModule.forRoot({ global: "yes" as any })).toThrow(AuthConfigurationError);
    expect(() => HttpAuthModule.forRoot({ autoMount: "no" as any })).toThrow(
      AuthConfigurationError,
    );
    expect(() => HttpAuthModule.forRealm(appAuth, { autoMount: 1 as any })).toThrow(
      AuthConfigurationError,
    );

    expect(Object.getOwnPropertyDescriptor(HttpAuthMiddleware, AUTO_MIDDLEWARE)?.value).toEqual({
      enabled: true,
      order: 100,
    });

    const READ_REALM = createToken<string>("test:auth-realm");
    const Consumer = defineModule({
      name: "AuthConsumer",
      providers: [
        {
          provide: READ_REALM,
          inject: [AuthService] as const,
          useFactory: (svc: AuthService) => svc.realm,
        },
      ],
      exports: [READ_REALM],
    });
    const coreApp = await createApp(
      defineModule({
        name: "GlobalAuthRoot",
        imports: [AuthModule.forRoot({ global: true }), Consumer],
      }),
    );
    try {
      await coreApp.init();
      expect(coreApp.get(READ_REALM)).toBe("default");
    } finally {
      await coreApp.close();
    }

    @Injectable()
    @Controller("/secure")
    class SecureController {
      @RequireAuth()
      @Get("/")
      me() {
        return { ok: true };
      }
    }

    const authMod = AuthModule.forRoot();
    const autoHttp = await HttpFactory.create(
      defineModule({
        name: "HttpAuthAutoOn",
        imports: [
          authMod,
          HttpAuthModule.forRoot({ imports: [authMod] }),
          HttpModule.forRoot({ controllers: [SecureController] }),
        ],
        providers: [SecureController],
      }),
    );
    try {
      expect((await autoHttp.inject("/secure")).status).toBe(401);
      const { token } = await autoHttp.get(AuthService).login("u1");
      const ok = await autoHttp.inject({
        path: "/secure",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(ok.status).toBe(200);
    } finally {
      await autoHttp.close();
    }

    const offAuthMod = AuthModule.forRoot();
    await expect(
      HttpFactory.create(
        defineModule({
          name: "HttpAuthAutoOff",
          imports: [
            offAuthMod,
            HttpAuthModule.forRoot({ imports: [offAuthMod], autoMount: false }),
            HttpModule.forRoot({ controllers: [SecureController] }),
          ],
          providers: [SecureController],
        }),
        { autoBootstrap: true },
      ),
    ).rejects.toBeInstanceOf(AuthConfigurationError);
  });

  it("attaches telemetry observers on AuthService with source deduplication", async () => {
    const svc = createAuthService();
    expect((svc as unknown as Record<PropertyKey, unknown>)[TELEMETRY_KIND]).toBe("auth");
    const attach = (svc as unknown as Record<PropertyKey, unknown>)[TELEMETRY_ATTACH] as (
      obs: AuthObserver,
    ) => void;
    expect(typeof attach).toBe("function");

    const source = Symbol("auth-otel");
    const events: string[] = [];
    const obsA: AuthObserver & Record<PropertyKey, unknown> = {
      [TELEMETRY_SOURCE]: source,
      onOperation(o) {
        events.push(`a:${o.operation}:${o.outcome}`);
      },
    };
    const obsB: AuthObserver & Record<PropertyKey, unknown> = {
      [TELEMETRY_SOURCE]: source,
      onOperation(o) {
        events.push(`b:${o.operation}:${o.outcome}`);
      },
    };
    attach.call(svc, obsA);
    attach.call(svc, obsB);
    attach.call(svc, obsA);

    const { token } = await svc.login("u42");
    await svc.verify(token);
    expect(events).toEqual(["a:login:success", "a:verify:success"]);
    expect(() => attach.call(svc, {} as AuthObserver)).toThrow(AuthConfigurationError);
  });

  it("createGraphQLAuth handles ALS reuse, Bearer header, signed cookie, RBAC, policy, public mode, and intercept ALS scoping", async () => {
    const secret = "graphql-cookie-secret";
    const service = createAuthService({
      auth: appAuth,
      resolveRoles: (id) => (id === "admin-1" ? ["admin"] : ["member"]),
      resolvePermissions: (id) => (id === "admin-1" ? ["post:read", "post:write"] : ["post:read"]),
    });

    const memberLogin = await service.login("member-1", { data: { name: "Mina" } });
    const adminLogin = await service.login("admin-1", { data: { name: "Ada" } });

    const mac = Buffer.from(
      new Bun.CryptoHasher("sha256", secret)
        .update("sid")
        .update("=")
        .update(memberLogin.token)
        .digest(),
    ).toString("base64url");
    const signedCookie = `sid=${encodeURIComponent(`s:${memberLogin.token}.${mac}`)}`;

    // 1. Bearer header + RBAC failure/success
    const adminGuard = createGraphQLAuth(appAuth, {
      service,
      roles: ["admin"],
      permissions: ["post:write"],
      policy: (s) => s.data.name === "Ada",
    });

    await expect(adminGuard.canActivate(makeGqlExecCtx())).rejects.toMatchObject({
      status: 401,
      extensions: { code: "UNAUTHENTICATED", realm: "app", reason: "not_logged_in" },
    });

    const memberCtx = makeGqlExecCtx({ authorization: `Bearer ${memberLogin.token}` });
    await expect(adminGuard.canActivate(memberCtx)).rejects.toMatchObject({
      status: 403,
      extensions: { code: "FORBIDDEN", realm: "app", reason: "missing_role" },
    });

    const adminCtx = makeGqlExecCtx({ authorization: `Bearer ${adminLogin.token}` });
    expect(await adminGuard.canActivate(adminCtx)).toBe(true);
    expect(getGraphQLSession(adminCtx, appAuth)?.subjectId).toBe("admin-1");
    expect(requireGraphQLSession(adminCtx.context, appAuth).data.name).toBe("Ada");

    // 2. Signed cookie + intercept() ALS scope
    const cookieGuard = createGraphQLAuth(appAuth, {
      service,
      cookieName: "sid",
      cookieSecret: secret,
    });
    const cookieCtx = makeGqlExecCtx({ cookie: signedCookie });
    const insideSubject = await cookieGuard.intercept(cookieCtx, async () => {
      return getCurrentSession(appAuth)?.subjectId;
    });
    expect(insideSubject).toBe("member-1");
    expect(getCurrentSession(appAuth)).toBeUndefined();

    // 3. Reuses existing ALS session without Authorization header
    const alsOnlyGuard = createGraphQLAuth(appAuth);
    const alsCtx = makeGqlExecCtx();
    const reused = await runWithAuthContext(memberLogin.session, async () => {
      return alsOnlyGuard.canActivate(alsCtx);
    });
    expect(reused).toBe(true);
    expect(getGraphQLSession(alsCtx, appAuth)?.sessionId).toBe(memberLogin.session.sessionId);

    // 4. throwOnDeny: false and public: true
    const softGuard = createGraphQLAuth(appAuth, { service, throwOnDeny: false });
    expect(await softGuard.canActivate(makeGqlExecCtx())).toBe(false);

    const publicGuard = createGraphQLAuth(appAuth, { service, public: true });
    const anonCtx = makeGqlExecCtx();
    expect(await publicGuard.canActivate(anonCtx)).toBe(true);
    expect(getGraphQLSession(anonCtx, appAuth)).toBeUndefined();
    expect(authErrorToGraphQL(new Error("other"))).toBeUndefined();
  });
});
