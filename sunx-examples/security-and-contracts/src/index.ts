import { defineModule, Injectable } from "@sunxjs/core";
import { AuthModule, defineAuth, type AuthServiceOf } from "@sunxjs/auth";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";
import { Field, GraphQLModule, ObjectType, Query, Resolver } from "@sunxjs/graphql";
import {
  Controller,
  defineController,
  Get,
  HttpError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type RouteContext,
} from "@sunxjs/http";
import { createHttpClient, defineHttpContract } from "@sunxjs/http/client";
import { typebox } from "@sunxjs/http/typebox";
import { bodyLimit } from "@sunxjs/http-body-limit";
import { helmet } from "@sunxjs/http-helmet";
import { ipFilter } from "@sunxjs/http-ip-filter";
import { proxy } from "@sunxjs/http-proxy";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { getWebhook, signWebhookPayload, webhook } from "@sunxjs/http-webhook";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  Idempotent,
  MemoryIdempotencyStore,
} from "@sunxjs/idempotency";
import { generateTypeScriptClient, OpenApiExplorer, OpenApiModule } from "@sunxjs/openapi";
import { createRpcClient, defineProcedure, defineRpcRouter, RpcModule } from "@sunxjs/rpc";
import { Type } from "@sinclair/typebox";
import { z } from "zod";

// ── 1. Multi-Realm Auth definitions (User vs Admin isolation) ───────────
export const userAuth = defineAuth({
  realm: "user",
  roles: ["member", "vip"] as const,
  permissions: ["order:read", "order:write"] as const,
}).withData<{ readonly role: "member" | "vip" }>();

export const adminAuth = defineAuth({
  realm: "admin",
  roles: ["superadmin"] as const,
  permissions: ["admin:*", "order:*"] as const,
}).withData<{ readonly level: number }>();

export const userHttp = createHttpAuth(userAuth, {
  cookie: { name: "usr_sid", secret: "user-realm-cookie-secret-2026" },
});
export const adminHttp = createHttpAuth(adminAuth, {
  cookie: { name: "adm_sid", secret: "admin-realm-cookie-secret-2026" },
});

// ── 2. End-to-End HTTP Contract ─────────────────────────────────────────
export const paymentContract = defineHttpContract({
  createPayment: {
    method: "POST",
    path: "/payments",
    body: z.object({ amount: z.number().int().positive(), currency: z.string() }),
    response: z.object({ txId: z.string(), amount: z.number(), currency: z.string() }),
  },
  getInfo: {
    method: "GET",
    path: "/public/info",
    response: z.object({ service: z.string(), hardened: z.boolean() }),
  },
});

const PaymentBody = Type.Object({
  amount: Type.Integer({ minimum: 1 }),
  currency: Type.String({ minLength: 3, maxLength: 3 }),
});
const PaymentResp = Type.Object({
  txId: Type.String(),
  amount: Type.Integer(),
  currency: Type.String(),
});

// ── 3. Hardened GraphQL Schema (Depth / Masking / Introspection) ───────
@ObjectType()
class Node {
  @Field(String) id!: string;
  @Field(() => Node, { nullable: true }) child?: Node;
}

@Injectable()
@Resolver()
class HardenedResolver {
  @Query(() => Node)
  root(): Node {
    const leaf: Node = { id: "leaf" };
    return { id: "n1", child: { id: "n2", child: leaf } };
  }

  @Query(String)
  secretCrash(): string {
    throw new Error("INTERNAL_DB_PASSWORD=hunter2");
  }
}

// ── 4. Streaming RPC Router with cancellation tracking ──────────────────
export function createStreamingRpc(onStreamCleanedUp: () => void) {
  return defineRpcRouter({
    ticker: defineProcedure
      .input(z.object({ count: z.number().int().min(1) }))
      .stream(async function* ({ input, signal }) {
        try {
          for (let i = 1; i <= input.count; i++) {
            if (signal.aborted) break;
            yield { tick: i };
            await Bun.sleep(20);
          }
        } finally {
          onStreamCleanedUp();
        }
      }),
  });
}

// ── 5. Main Hardened Security & Contract App ────────────────────────────
export async function createSecurityApp() {
  let paymentExecutions = 0;
  let flakyPaymentCalls = 0;
  let rpcStreamCleanedUp = 0;

  @Controller("/user-zone")
  @userHttp.RequireAuth()
  @Injectable(userAuth.token)
  class UserZoneController {
    constructor(private readonly auth: AuthServiceOf<typeof userAuth>) {}

    @Post("/login")
    @userHttp.Public()
    async login(ctx: HttpContext) {
      const body = (await ctx.req.json()) as { userId: string; role: "member" | "vip" };
      const res = await userHttp.login(ctx, this.auth, body.userId, {
        data: { role: body.role },
      });
      return { token: res.token, sessionId: res.session.sessionId };
    }

    @Get("/profile")
    profile(ctx: HttpContext) {
      const s = userHttp.requireSession(ctx);
      return { realm: s.realm, subjectId: s.subjectId, role: s.data.role };
    }

    @Post("/write-order")
    @userHttp.RequirePermissions(["order:write"])
    writeOrder() {
      return { written: true };
    }

    @Post("/kick")
    @userHttp.Public()
    async kick(ctx: HttpContext) {
      const body = (await ctx.req.json()) as { userId: string };
      await this.auth.kickout(body.userId);
      return { kicked: body.userId };
    }
  }

  @Controller("/admin-zone")
  @adminHttp.RequireAuth()
  @Injectable(adminAuth.token)
  class AdminZoneController {
    constructor(private readonly auth: AuthServiceOf<typeof adminAuth>) {}

    @Post("/login")
    @adminHttp.Public()
    async login(ctx: HttpContext) {
      const body = (await ctx.req.json()) as { adminId: string };
      const res = await adminHttp.login(ctx, this.auth, body.adminId, { data: { level: 9 } });
      return { token: res.token };
    }

    @Get("/vault")
    vault(ctx: HttpContext) {
      const s = adminHttp.requireSession(ctx);
      return { realm: s.realm, adminId: s.subjectId, level: s.data.level };
    }
  }

  const payOpts = {
    path: "/",
    body: typebox(PaymentBody),
    response: typebox(PaymentResp),
  } as const;

  @Controller("/payments")
  @Injectable()
  class PaymentsController {
    @Post(payOpts)
    @Idempotent({ onConflict: "wait", waitTimeout: 3000, pollInterval: 10 })
    async create(ctx: RouteContext<typeof payOpts>) {
      paymentExecutions += 1;
      const seq = paymentExecutions;
      await Bun.sleep(30);
      return {
        txId: `tx_${seq}`,
        amount: ctx.valid.body.amount,
        currency: ctx.valid.body.currency,
        secretCardCvv: "999",
      };
    }

    @Post("/strict-reject")
    @Idempotent({ onConflict: "reject" })
    async strictReject() {
      await Bun.sleep(60);
      return { ok: true };
    }

    @Post("/flaky")
    @Idempotent()
    flaky() {
      flakyPaymentCalls += 1;
      if (flakyPaymentCalls === 1) {
        throw new HttpError(500, "bank timeout");
      }
      return { recoveredOn: flakyPaymentCalls };
    }
  }

  const PublicController = defineController({ name: "PublicController", path: "/public" }, (r) => {
    r.get("/info", () => ({ service: "security-and-contracts", hardened: true }));
    r.post("/echo", async (ctx) => ({ size: (await ctx.req.text()).length }));
  });

  const rpcRouter = createStreamingRpc(() => {
    rpcStreamCleanedUp += 1;
  });

  const userAuthMod = AuthModule.forRealm(userAuth, {
    resolveRoles: (_sub, s) => [s.data.role],
    resolvePermissions: (_sub, s) =>
      s.data.role === "vip" ? (["order:read", "order:write"] as const) : (["order:read"] as const),
  });
  const adminAuthMod = AuthModule.forRealm(adminAuth, {
    resolveRoles: () => ["superadmin"] as const,
    resolvePermissions: () => ["admin:*", "order:*"] as const,
  });

  const app = await HttpFactory.create(
    defineModule({
      name: "SecurityAppRoot",
      imports: [
        userAuthMod,
        adminAuthMod,
        HttpAuthModule.forRealm(userAuth, {
          imports: [userAuthMod],
          cookie: { name: "usr_sid", secret: "user-realm-cookie-secret-2026" },
        }),
        HttpAuthModule.forRealm(adminAuth, {
          imports: [adminAuthMod],
          cookie: { name: "adm_sid", secret: "admin-realm-cookie-secret-2026" },
        }),
        IdempotencyModule.forRoot({
          store: new MemoryIdempotencyStore(),
          global: true,
        }),
        GraphQLModule.forRoot({
          path: "/graphql",
          maxDepth: 2,
          maxBodySize: 512,
          introspection: false,
          graphiql: false,
          maskErrors: true,
        }),
        RpcModule.forRoot({
          router: rpcRouter,
          prefix: "/rpc",
        }),
        OpenApiModule.forRoot({
          title: "Hardened Security API",
          version: "1.0.0",
        }),
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [
            helmet(),
            (() => {
              // Workaround for 0.0.5 unmatchedChain ignoring pathPrefix (fixed in workspace 0.0.6-rc)
              // Note: bodyLimit also lacks a built-in `skip` option unlike other HTTP middlewares
              const bl = bodyLimit({ maxBytes: 256 });
              return {
                pathPrefix: "/public",
                handle(ctx: HttpContext, next: () => Promise<Response>) {
                  return ctx.path.startsWith("/public") ? bl.handle(ctx, next) : next();
                },
              };
            })(),
            {
              ...rateLimit({
                limit: 4,
                window: 10_000,
                skip: (ctx) => ctx.path !== "/public/info",
              }),
              matchPaths: ["/public/info"],
            },
            IdempotencyMiddleware,
          ],
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [
        UserZoneController,
        AdminZoneController,
        PaymentsController,
        PublicController,
        HardenedResolver,
      ],
    }),
    { logger: false },
  );

  return {
    app,
    rpcRouter,
    stats: () => ({ paymentExecutions, flakyPaymentCalls, rpcStreamCleanedUp }),
    generateClientSource: () => generateTypeScriptClient(app.get(OpenApiExplorer).document),
  };
}

// ── 6. Dedicated Edge Defense App (IP Filter + Webhook + Proxy SSRF) ────
export async function createEdgeDefenseApp(upstreamUrl: string, webhookSecret: string) {
  const EdgeCtrl = defineController({ name: "EdgeCtrl", path: "/" }, (r) => {
    r.get("/internal/ping", () => ({ ok: true }));
    r.post("/hooks/events", (ctx) => {
      const wh = getWebhook(ctx);
      return { verified: true, eventId: wh?.timestamp ?? null };
    });
  });

  const app = await HttpFactory.create(
    defineModule({
      name: "EdgeDefenseRoot",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [
            {
              // Workaround for 0.0.5 unmatchedChain ignoring pathPrefix/matchPaths (fixed in workspace 0.0.6-rc)
              ...ipFilter({
                allow: ["10.0.0.0/8", "127.0.0.1"],
                deny: ["10.0.0.99"],
                skip: (ctx) => !ctx.path.startsWith("/internal"),
              }),
              pathPrefix: "/internal",
            },
            {
              ...webhook({
                preset: "hmac",
                secret: webhookSecret,
                signatureHeader: "x-webhook-sig",
                timestampHeader: "x-webhook-ts",
                toleranceSec: 60,
                skip: (ctx) => ctx.path !== "/hooks/events",
              }),
              matchPaths: ["/hooks/events"],
            },
            proxy({
              target: upstreamUrl,
              prefix: "/upstream",
              stripPrefix: true,
            }),
          ],
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [EdgeCtrl],
    }),
    { logger: false },
  );

  return { app };
}

export { createHttpClient, createRpcClient, signWebhookPayload };

if (import.meta.main) {
  const sec = await createSecurityApp();
  await sec.app.bootstrap();
  console.log("Generated OpenAPI TS SDK length:", sec.generateClientSource().length);
  await sec.app.close();
}
