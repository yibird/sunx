import { defineModule, Injectable } from "@sunxjs/core";
import {
  AuthModule,
  defineAuth,
  getCurrentSession,
  hashPassword,
  verifyPassword,
  type AuthServiceOf,
} from "@sunxjs/auth";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";
import { Controller, Get, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";

export const userAuth = defineAuth({
  realm: "user",
  roles: ["member", "admin"] as const,
  permissions: ["invoice:read", "invoice:write", "invoice:*"] as const,
  devices: ["web", "mobile"] as const,
}).withData<{ readonly tenantId: string; readonly role: "member" | "admin" }>();

export const userHttp = createHttpAuth(userAuth, {
  cookie: { name: "sid", secret: "example-hmac-cookie-secret-2026" },
});

@Controller("/invoices")
@userHttp.RequireAuth()
@Injectable(userAuth.token)
export class InvoicesController {
  constructor(private readonly auth: AuthServiceOf<typeof userAuth>) {}

  @Post("/login")
  @userHttp.Public()
  async login(ctx: HttpContext) {
    const body = (await ctx.req.json()) as { userId: string; role: "member" | "admin" };
    const out = await userHttp.login(ctx, this.auth, body.userId, {
      device: "web",
      data: { tenantId: "t-1", role: body.role },
    });
    return { token: out.token, sessionId: out.session.sessionId };
  }

  @Get("/me")
  me(ctx: HttpContext) {
    const s = userHttp.requireSession(ctx);
    const als = getCurrentSession(userAuth);
    return {
      userId: s.subjectId,
      tenantId: s.data.tenantId,
      alsMatch: als?.sessionId === s.sessionId,
    };
  }

  @Post("/refund")
  @userHttp.RequirePermissions(["invoice:write"])
  refund() {
    return { refunded: true };
  }
}

export function createAuthApp() {
  return HttpFactory.create(
    defineModule({
      name: "AuthDemoRoot",
      imports: [
        AuthModule.forRoot({
          auth: userAuth,
          mode: "stateful",
          global: true,
          resolveRoles: (_subjectId, session) => [session.data.role],
          resolvePermissions: (_subjectId, session) =>
            session.data.role === "admin" ? (["invoice:*"] as const) : (["invoice:read"] as const),
        }),
        HttpAuthModule.forRealm(userAuth, {
          cookie: { name: "sid", secret: "example-hmac-cookie-secret-2026" },
        }),
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
      ],
      providers: [InvoicesController],
    }),
    { logger: false },
  );
}

export { hashPassword, verifyPassword };

if (import.meta.main) {
  await using app = await createAuthApp();
  const srv = await app.listen(3001);
  console.log("Auth demo listening at", srv.url);
}
