import { describe, expect, it } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import {
  Controller,
  CookieJar,
  ErrorFilter,
  Get,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type UpgradeContext,
} from "@sunxjs/http";
import {
  createRpcServer,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RpcError,
} from "@sunxjs/rpc";
import {
  AuthConfigurationError,
  AuthModule,
  AuthService,
  defineAuth,
  getCurrentSession,
  type AuthServiceOf,
} from "../index.ts";
import {
  createHttpAuth,
  HttpAuthMiddleware,
  HttpAuthModule,
  RequireAuth,
} from "../src/http/index.ts";
import { createRpcAuth } from "../src/rpc/index.ts";
import { createTestAuth } from "../src/testing/contracts.ts";

describe("@sunxjs/auth/http and @sunxjs/auth/rpc integration", () => {
  const userAuth = defineAuth({
    realm: "user",
    roles: ["member", "admin"] as const,
    permissions: ["order:read", "order:write", "order:*"] as const,
    devices: ["web", "ios"] as const,
  }).withData<{ readonly tenantId: string }>();

  const adminAuth = defineAuth({
    realm: "admin",
    roles: ["super_admin"] as const,
    permissions: ["system:audit"] as const,
    devices: ["console"] as const,
  });

  const cookieSecret = "cookie-hmac-secret-key-2026";
  const userHttp = createHttpAuth(userAuth, {
    cookie: { name: "user_sid", secret: cookieSecret },
  });
  const adminHttp = createHttpAuth(adminAuth, {
    header: "x-admin-token",
    scheme: null,
  });

  it("enforces stacked decorators, multi-realm isolation, signed cookies, ALS, and 401/403 codes via HttpFactory.inject()", async () => {
    @Controller("/orders")
    @userHttp.RequireAuth()
    @Injectable(userAuth.token)
    class OrdersController {
      constructor(private readonly auth: AuthServiceOf<typeof userAuth>) {}

      @Post("/login")
      @userHttp.Public()
      async login(ctx: HttpContext) {
        const body = (await ctx.req.json()) as { userId: string; device?: "web" | "ios" };
        const result = await userHttp.login(ctx, this.auth, body.userId, {
          device: body.device ?? "web",
          data: { tenantId: "tenant-1" },
        });
        return { token: result.token, sessionId: result.session.sessionId };
      }

      @Get("/public-info")
      @userHttp.Public()
      publicInfo(ctx: HttpContext) {
        const session = userHttp.getSession(ctx);
        return { authenticated: session !== undefined, subjectId: session?.subjectId ?? null };
      }

      @Get("/me")
      me(ctx: HttpContext) {
        const session = userHttp.requireSession(ctx);
        const alsSession = getCurrentSession(userAuth);
        return {
          subjectId: session.subjectId,
          tenantId: session.data.tenantId,
          alsMatch: alsSession?.sessionId === session.sessionId,
        };
      }

      @Get("/:ownerId")
      @userHttp.RequirePermissions(["order:read"], { orRole: "admin" })
      @userHttp.UsePolicy((session, ctx) => session.subjectId === ctx.params.ownerId)
      getOwned(ctx: HttpContext<{ readonly ownerId: string }>) {
        return { ownerId: ctx.params.ownerId };
      }

      @Post("/logout")
      async logout(ctx: HttpContext) {
        const ok = await userHttp.logout(ctx, this.auth);
        return { ok };
      }
    }

    @Controller("/admin")
    @adminHttp.RequireRoles("super_admin")
    @Injectable(adminAuth.token)
    class AdminController {
      constructor(private readonly auth: AuthServiceOf<typeof adminAuth>) {}

      @Post("/login")
      @adminHttp.Public()
      async login() {
        const res = await this.auth.login("root-1", { device: "console" });
        return { token: res.token };
      }

      @Get("/audit")
      @adminHttp.RequirePermissions("system:audit")
      audit(ctx: HttpContext) {
        return { adminId: adminHttp.requireSession(ctx).subjectId };
      }
    }

    @Injectable()
    class CodeErrorFilter extends ErrorFilter {
      constructor() {
        super({ includeCode: true });
      }
    }

    const userAuthMod = AuthModule.forRealm(userAuth, {
      concurrency: { policy: "replace-same-device" },
      resolveRoles: (id) => (id === "u-admin" ? ["admin"] : ["member"]),
      resolvePermissions: (id) => (id === "u-member" ? ["order:read"] : []),
    });
    const adminAuthMod = AuthModule.forRealm(adminAuth, {
      resolveRoles: () => ["super_admin"],
      resolvePermissions: () => ["system:audit"],
    });

    const AppModule = defineModule({
      name: "HttpAuthIntegrationModule",
      imports: [
        userAuthMod,
        adminAuthMod,
        HttpAuthModule.forRealm(userAuth, { imports: [userAuthMod], ...userHttp.options }),
        HttpAuthModule.forRealm(adminAuth, { imports: [adminAuthMod], ...adminHttp.options }),
        HttpModule.forRoot({
          controllers: [OrdersController, AdminController],
          middleware: [userHttp.middlewareToken, adminHttp.middlewareToken],
          onError: CodeErrorFilter,
        }),
      ],
      providers: [OrdersController, AdminController, CodeErrorFilter],
    });

    const app = await HttpFactory.create(AppModule);
    try {
      // 1. Unauthenticated protected route -> 401 + WWW-Authenticate
      const unauth = await app.inject("/orders/me");
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain('realm="user"');
      expect(await unauth.json()).toMatchObject({
        statusCode: 401,
        details: { realm: "user", reason: "not_logged_in" },
      });

      // 2. Public route works anonymously
      const anonPub = await app.inject("/orders/public-info");
      expect(anonPub.status).toBe(200);
      expect(await anonPub.json()).toEqual({ authenticated: false, subjectId: null });

      // 3. Login sets HttpOnly signed cookie
      const loginRes = await app.inject({
        method: "POST",
        path: "/orders/login",
        json: { userId: "u-member", device: "web" },
      });
      expect(loginRes.status).toBe(201);
      const setCookieHeader = loginRes.headers.get("set-cookie");
      expect(setCookieHeader).toContain("user_sid=s%3A");
      expect(setCookieHeader?.toLowerCase()).toContain("httponly");
      const cookiePair = setCookieHeader!.split(";")[0]!;
      const { token: memberToken } = (await loginRes.json()) as { token: string };

      // 4. Signed cookie authenticates /orders/me AND populates ALS context
      const meRes = await app.inject({
        path: "/orders/me",
        headers: { cookie: cookiePair },
      });
      expect(meRes.status).toBe(200);
      expect(await meRes.json()).toEqual({
        subjectId: "u-member",
        tenantId: "tenant-1",
        alsMatch: true,
      });

      // 5. Public route with valid token resolves optional session
      const authPub = await app.inject({
        path: "/orders/public-info",
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(await authPub.json()).toEqual({ authenticated: true, subjectId: "u-member" });

      // 6. Query token is NOT accepted by default (security default)
      const queryRejected = await app.inject(`/orders/me?token=${encodeURIComponent(memberToken)}`);
      expect(queryRejected.status).toBe(401);

      // 7. Stacked @RequirePermissions + @UsePolicy
      const ownAllowed = await app.inject({
        path: "/orders/u-member",
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(ownAllowed.status).toBe(200);

      const otherDenied = await app.inject({
        path: "/orders/u-someone-else",
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(otherDenied.status).toBe(403);
      expect(await otherDenied.json()).toMatchObject({
        statusCode: 403,
        details: { realm: "user", reason: "policy_denied" },
      });

      // 8. Second web login replaces first web session -> cookie request gets 401 replaced + cookie auto-cleared!
      const secondLogin = await app.inject({
        method: "POST",
        path: "/orders/login",
        json: { userId: "u-member", device: "web" },
      });
      expect(secondLogin.status).toBe(201);

      const replacedRes = await app.inject({
        path: "/orders/me",
        headers: { cookie: cookiePair },
      });
      expect(replacedRes.status).toBe(401);
      expect(await replacedRes.json()).toMatchObject({
        details: { realm: "user", reason: "replaced" },
      });
      expect(replacedRes.headers.get("set-cookie")).toContain("Max-Age=0");

      // 9. Multi-realm isolation: user token cannot access admin route; admin token works on admin route
      const adminDeniedWithUserToken = await app.inject({
        path: "/admin/audit",
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(adminDeniedWithUserToken.status).toBe(401);
      expect(await adminDeniedWithUserToken.json()).toMatchObject({
        details: { realm: "admin", reason: "not_logged_in" },
      });

      const adminLogin = await app.inject({ method: "POST", path: "/admin/login" });
      const { token: adminToken } = (await adminLogin.json()) as { token: string };
      const adminAudit = await app.inject({
        path: "/admin/audit",
        headers: { "x-admin-token": adminToken },
      });
      expect(adminAudit.status).toBe(200);
      expect(await adminAudit.json()).toEqual({ adminId: "root-1" });
    } finally {
      await app.close();
    }
  });

  it("fails closed at startup when a decorated route is missing HttpAuthMiddleware", async () => {
    @Controller("/secret")
    @RequireAuth()
    @Injectable()
    class UnwiredController {
      @Get("/")
      index() {
        return { ok: true };
      }
    }

    const BrokenModule = defineModule({
      name: "BrokenHttpAuthModule",
      imports: [HttpModule.forRoot({ controllers: [UnwiredController] })],
      providers: [UnwiredController],
    });

    const brokenApp = await HttpFactory.create(BrokenModule);
    try {
      await expect(brokenApp.inject("/secret")).rejects.toThrow(AuthConfigurationError);
    } finally {
      await brokenApp.close();
    }
  });

  it("supports single-realm HttpAuthModule.forRoot with HttpAuthMiddleware class and WebSocket authenticateUpgrade", async () => {
    @Controller("/profile")
    @RequireAuth()
    @Injectable()
    class ProfileController {
      @Get("/")
      me() {
        return { ok: true, id: getCurrentSession()?.subjectId };
      }
    }

    const authMod = AuthModule.forRoot({ ttl: 60 * 60_000 });
    const AppModule = defineModule({
      name: "SingleRealmHttpModule",
      imports: [
        authMod,
        HttpAuthModule.forRoot({ imports: [authMod] }),
        HttpModule.forRoot({
          controllers: [ProfileController],
          middleware: [HttpAuthMiddleware],
        }),
      ],
      providers: [ProfileController],
    });

    const app = await HttpFactory.create(AppModule);
    try {
      const auth = app.get(AuthService);
      const unauth = await app.inject("/profile");
      expect(unauth.status).toBe(401);

      const login = await auth.login("p-1");
      const ok = await app.inject({
        path: "/profile",
        headers: { authorization: `Bearer ${login.token}` },
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, id: "p-1" });
    } finally {
      await app.close();
    }

    // WebSocket Upgrade authentication helper
    const wsHarness = createTestAuth({
      auth: userAuth,
      resolveRoles: () => ["member"],
      resolvePermissions: () => ["order:read"],
    });
    const login = await wsHarness.service.login("ws-user", { data: { tenantId: "t-ws" } });

    const makeUpgradeCtx = (url: string, headersInit?: Record<string, string>): UpgradeContext => {
      const req = new Request(url, {
        headers: headersInit,
      }) as unknown as UpgradeContext["request"];
      return {
        request: req,
        gateway: "OrdersGateway",
        path: "/ws/orders",
        params: {},
        headers: req.headers,
        query: new URL(url).searchParams,
        cookies: new CookieJar(req),
        ip: "127.0.0.1",
      };
    };

    const rejected = await userHttp.authenticateUpgrade(
      makeUpgradeCtx("http://localhost/ws/orders"),
      wsHarness.service,
    );
    expect(rejected).toBeInstanceOf(Response);
    expect((rejected as Response).status).toBe(401);

    const allowed = await userHttp.authenticateUpgrade(
      makeUpgradeCtx(`http://localhost/ws/orders?token=${encodeURIComponent(login.token)}`),
      wsHarness.service,
      { sources: ["header", "query"], permissions: ["order:read"] },
    );
    expect(allowed).not.toBeInstanceOf(Response);
    if (!(allowed instanceof Response)) {
      expect(allowed.allow).toBe(true);
      expect(allowed.session.subjectId).toBe("ws-user");
    }

    await wsHarness.service.close();
  });

  it("enforces @sunxjs/auth/rpc interceptor across public, unary, and streaming procedures", async () => {
    const rpcHarness = createTestAuth({
      auth: userAuth,
      resolveRoles: (id) => (id === "u-admin" ? ["admin"] : ["member"]),
      resolvePermissions: (id) => (id === "u-member" ? ["order:read"] : []),
    });
    const userRpc = createRpcAuth(userAuth);

    const router = defineRpcRouter({
      health: defineProcedure.meta(userRpc.publicMeta()).query(() => ({ ok: true })),
      orders: defineRpcRouter({
        list: defineProcedure
          .meta(userRpc.meta({ permissions: ["order:read"], orRole: "admin" }))
          .query(({ ctx }) => {
            const session = userRpc.requireSession(ctx);
            return {
              subjectId: session.subjectId,
              alsId: getCurrentSession(userAuth)?.subjectId,
            };
          }),
        streamEvents: defineProcedure
          .meta(userRpc.meta({ roles: ["admin"] }))
          .stream(async function* ({ ctx }) {
            const session = userRpc.requireSession(ctx);
            yield { event: "connected", user: session.subjectId };
          }),
      }),
    });

    const server = createRpcServer({
      router,
      interceptors: [userRpc.interceptor(rpcHarness.service)],
    });

    try {
      // Public procedure succeeds without token
      const health = await server.call("health", undefined);
      expect(health).toEqual({ ok: true });

      // Protected procedure without token -> RPC UNAUTHENTICATED
      try {
        await server.call("orders.list", undefined);
        expect.unreachable("should reject unauthenticated RPC call");
      } catch (err) {
        expect(err).toBeInstanceOf(RpcError);
        const rpcErr = err as RpcError;
        expect(rpcErr.rpcCode).toBe(RPC_CODES.Unauthenticated);
        expect(rpcErr.httpStatus).toBe(401);
        expect(rpcErr.details).toMatchObject({
          realm: "user",
          reason: "not_logged_in",
        });
      }

      const memberLogin = await rpcHarness.service.login("u-member", {
        data: { tenantId: "t-rpc" },
      });
      const adminLogin = await rpcHarness.service.login("u-admin", {
        data: { tenantId: "t-rpc" },
      });

      // Authorized unary call succeeds and binds ALS
      const listRes = await server.call("orders.list", undefined, {
        headers: { authorization: `Bearer ${memberLogin.token}` },
      });
      expect(listRes).toEqual({ subjectId: "u-member", alsId: "u-member" });

      // Member calling admin-only stream -> RPC PERMISSION_DENIED (403)
      const memberCaller = server.caller({
        headers: { authorization: `Bearer ${memberLogin.token}` },
      });
      try {
        for await (const _chunk of memberCaller.orders.streamEvents.stream()) {
          // consume
        }
        expect.unreachable("should reject non-admin stream");
      } catch (err) {
        expect(err).toBeInstanceOf(RpcError);
        expect((err as RpcError).rpcCode).toBe(RPC_CODES.PermissionDenied);
        expect((err as RpcError).httpStatus).toBe(403);
      }

      // Admin calling admin-only stream succeeds
      const adminCaller = server.caller({
        headers: { authorization: `Bearer ${adminLogin.token}` },
      });
      const received: unknown[] = [];
      for await (const chunk of adminCaller.orders.streamEvents.stream()) {
        received.push(chunk);
      }
      expect(received).toEqual([{ event: "connected", user: "u-admin" }]);
    } finally {
      await server.close();
      await rpcHarness.service.close();
    }
  });
});
