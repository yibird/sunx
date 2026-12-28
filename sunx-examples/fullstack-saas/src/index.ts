import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import {
  AuthModule,
  defineAuth,
  getCurrentSession,
  hashPassword,
  verifyPassword,
  type AuthServiceOf,
} from "@sunxjs/auth";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";
import { Cache, CacheModule, MemoryStore } from "@sunxjs/cache";
import { Config, defineModule, Injectable } from "@sunxjs/core";
import {
  drizzleCheck,
  drizzleInMemory,
  DrizzleModule,
  InjectDrizzle,
  InjectTransactionHost,
  Transactional,
  type DrizzleTransactionHost,
} from "@sunxjs/drizzle";
import { EmailModule, escapeHtml, Mailer, MemoryEmailTransport } from "@sunxjs/email";
import {
  BadRequestError,
  Controller,
  defineController,
  Get,
  HttpFactory,
  HttpModule,
  NotFoundError,
  Post,
  type HttpContext,
  type RouteContext,
} from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";
import { bodyLimit } from "@sunxjs/http-body-limit";
import { cors } from "@sunxjs/http-cors";
import { etag } from "@sunxjs/http-etag";
import { health } from "@sunxjs/http-health";
import { helmet } from "@sunxjs/http-helmet";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { timing } from "@sunxjs/http-timing";
import { IdempotencyMiddleware, IdempotencyModule, Idempotent } from "@sunxjs/idempotency";
import { createStructuredLogger, LoggerModule, MemoryTransport } from "@sunxjs/logger";
import { getRequestLogger, getRequestTrace, httpLogging } from "@sunxjs/logger/http";
import {
  createPrometheusTelemetry,
  ObservabilityModule,
  PROMETHEUS_CONTENT_TYPE,
} from "@sunxjs/observability";
import { generateTypeScriptClient, OpenApiModule } from "@sunxjs/openapi";
import {
  MemoryQueueDriver,
  Process,
  Processor,
  QueueManager,
  QueueModule,
  type JobContext,
} from "@sunxjs/queue";
import { compose, fallback, retry, timeout } from "@sunxjs/resilience";
import { Cron, MemoryScheduleLock, ScheduleModule, Scheduler } from "@sunxjs/schedule";
import {
  LocalStorageDriver,
  MemoryStorageDriver,
  StorageManager,
  StorageModule,
} from "@sunxjs/storage";
import { defineRelations, eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// ============================================================================
// 1. Database Schema (Drizzle 1.0 + SQLite)
// ============================================================================
export const wallets = sqliteTable("wallets", {
  userId: text("user_id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  email: text("email").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull(),
  balanceCents: integer("balance_cents").notNull(),
});

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  sku: text("sku").notNull(),
  amountCents: integer("amount_cents").notNull(),
  status: text("status").notNull(),
  receiptKey: text("receipt_key"),
});

export const relations = defineRelations({ wallets, orders });

function initSchema(client: Database): void {
  client.exec(`
    CREATE TABLE IF NOT EXISTS wallets (
      user_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      balance_cents INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      receipt_key TEXT
    );
  `);
}

// ============================================================================
// 2. Multi-Tenant Auth & RBAC Definition
// ============================================================================
export const saasAuth = defineAuth({
  realm: "saas",
  roles: ["member", "admin"] as const,
  permissions: ["orders:read", "orders:create", "orders:reconcile", "orders:*"] as const,
  devices: ["web", "api"] as const,
}).withData<{
  readonly tenantId: string;
  readonly email: string;
  readonly role: "member" | "admin";
}>();

export const saasHttpAuth = createHttpAuth(saasAuth, {
  cookie: { name: "saas_sid", secret: "saas-hmac-cookie-secret-2026" },
});

// ============================================================================
// 3. Schemas (TypeBox)
// ============================================================================
const LoginBody = Type.Object({
  userId: Type.String({ minLength: 1 }),
  password: Type.String({ minLength: 1 }),
});

const CreateOrderBody = Type.Object({
  sku: Type.String({ minLength: 1, maxLength: 64 }),
  amountCents: Type.Integer({ minimum: 100, maximum: 1_000_000 }),
  simulateFailure: Type.Optional(Type.Boolean()),
});

const OrderDto = Type.Object({
  id: Type.String(),
  tenantId: Type.String(),
  userId: Type.String(),
  sku: Type.String(),
  amountCents: Type.Integer(),
  status: Type.String(),
});

const loginRoute = {
  path: "/login",
  body: typebox(LoginBody),
} as const;

const createOrderRoute = {
  path: "/",
  body: typebox(CreateOrderBody),
  response: typebox(OrderDto),
} as const;

export class SaasConfig extends Config<{
  readonly app: { readonly name: string };
  readonly billing: { readonly currency: string };
}> {}

// ============================================================================
// 4. Fullstack Application Factory (integrates 18+ @sunxjs/* modules)
// ============================================================================
export async function createFullstackSaasApp() {
  const storageDir = mkdtempSync(join(tmpdir(), "sunx-fullstack-saas-"));
  const db = drizzleInMemory({ relations, setup: initSchema });
  const emailTransport = new MemoryEmailTransport();
  const logMemory = new MemoryTransport();
  // Note (0.0.5 bug): trailing "_" in prefix produces double underscore ("saas__http_*"), so use "saas".
  const prom = createPrometheusTelemetry({ prefix: "saas" });
  const logger = createStructuredLogger({
    level: "info",
    transports: [logMemory],
    mask: { fields: ["password", "token", "authorization"] },
  });

  // Seed two users in tenant "acme" (member & admin)
  const memberHash = await hashPassword("member-pass-123");
  const adminHash = await hashPassword("admin-pass-456");
  await db.insert(wallets).values([
    {
      userId: "u-member",
      tenantId: "acme",
      email: "member@acme.test",
      passwordHash: memberHash,
      role: "member",
      balanceCents: 5_000,
    },
    {
      userId: "u-admin",
      tenantId: "acme",
      email: "admin@acme.test",
      passwordHash: adminHash,
      role: "admin",
      balanceCents: 50_000,
    },
  ]);

  let pricingHits = 0;
  let reconciledCount = 0;
  const pricingPolicy = compose(
    fallback({ handler: () => ({ discountBps: 0, degraded: true }) }),
    retry({ maxAttempts: 2, baseDelay: 2, jitter: "none" }),
    timeout(500),
  );

  @Injectable(Cache, QueueManager)
  class OrderDomainService {
    @InjectDrizzle()
    db!: typeof db;

    @InjectTransactionHost()
    txHost!: DrizzleTransactionHost<typeof db>;

    constructor(
      private readonly cache: Cache,
      private readonly queues: QueueManager,
    ) {}

    async authenticate(userId: string, password: string) {
      const row = await this.db.query.wallets.findFirst({ where: { userId } });
      if (!row || !(await verifyPassword(password, row.passwordHash))) {
        return undefined;
      }
      return row;
    }

    async getBalance(userId: string): Promise<number> {
      const row = await this.db.query.wallets.findFirst({ where: { userId } });
      return row?.balanceCents ?? 0;
    }

    async fetchPricingDiscount(sku: string): Promise<{ discountBps: number; degraded: boolean }> {
      // Note (0.0.5 type bug): @sunxjs/resilience compose(fallback, retry, timeout) widens return type to unknown.
      return (await pricingPolicy.execute(async () => {
        pricingHits++;
        if (sku === "FLAKY_DEGRADED") {
          throw new Error("upstream-pricing-down");
        }
        return { discountBps: sku.startsWith("PRO") ? 1000 : 0, degraded: false };
      })) as { discountBps: number; degraded: boolean };
    }

    @Transactional()
    async createOrderTx(input: {
      userId: string;
      tenantId: string;
      email: string;
      sku: string;
      amountCents: number;
      simulateFailure?: boolean;
    }) {
      const wallet = await this.db.query.wallets.findFirst({ where: { userId: input.userId } });
      if (!wallet) throw new NotFoundError("Wallet not found");
      if (wallet.balanceCents < input.amountCents) {
        throw new BadRequestError("Insufficient wallet balance");
      }

      const id = `ord_${crypto.randomUUID().slice(0, 8)}`;
      await this.db
        .update(wallets)
        .set({ balanceCents: wallet.balanceCents - input.amountCents })
        .where(eq(wallets.userId, input.userId));

      await this.db.insert(orders).values({
        id,
        tenantId: input.tenantId,
        userId: input.userId,
        sku: input.sku,
        amountCents: input.amountCents,
        status: "paid",
      });

      if (input.simulateFailure) {
        throw new BadRequestError("Simulated downstream ledger failure (tx must roll back)");
      }

      // Note (0.0.5 bug): enqueueing to MemoryQueueDriver directly inside @Transactional() leaks
      // Drizzle's finished ALS transaction context into the background worker (TransactionFinishedError).
      // Enqueueing in afterCommit() both avoids uncommitted-read races and works around 0.0.5 ALS leakage.
      this.txHost.afterCommit(async () => {
        await this.cache.del(`orders:user:${input.userId}`);
        await this.queues.queue("fulfillment").enqueue("issue-receipt", {
          orderId: id,
          email: input.email,
          sku: input.sku,
          amountCents: input.amountCents,
        });
      });

      return {
        id,
        tenantId: input.tenantId,
        userId: input.userId,
        sku: input.sku,
        amountCents: input.amountCents,
        status: "paid",
      };
    }

    async listOrdersCached(userId: string) {
      return this.cache.getOrSet(
        `orders:user:${userId}`,
        async () => {
          const rows = await this.db.select().from(orders).where(eq(orders.userId, userId));
          return rows;
        },
        { ttl: 30_000 },
      );
    }

    async reconcileAll(): Promise<number> {
      const rows = await this.db.select().from(orders);
      reconciledCount = rows.length;
      return reconciledCount;
    }
  }

  @Processor("fulfillment")
  @Injectable(Mailer, StorageManager)
  class FulfillmentProcessor {
    @InjectDrizzle()
    db!: typeof db;

    constructor(
      private readonly mailer: Mailer,
      private readonly storage: StorageManager,
    ) {}

    @Process("issue-receipt")
    async issueReceipt(
      ctx: JobContext<{ orderId: string; email: string; sku: string; amountCents: number }>,
    ) {
      const receiptKey = `receipts/${ctx.data.orderId}.json`;
      await this.storage.disk("receipts").put(
        receiptKey,
        JSON.stringify({
          orderId: ctx.data.orderId,
          sku: ctx.data.sku,
          amountCents: ctx.data.amountCents,
          issuedAt: new Date().toISOString(),
        }),
      );
      await this.db.update(orders).set({ receiptKey }).where(eq(orders.id, ctx.data.orderId));
      await this.mailer.sendTemplate(
        "order-receipt",
        { orderId: ctx.data.orderId, sku: ctx.data.sku, amountCents: ctx.data.amountCents },
        { to: ctx.data.email },
      );
    }
  }

  @Injectable(OrderDomainService)
  class ReconciliationJobs {
    constructor(private readonly ordersSvc: OrderDomainService) {}

    @Cron("0 * * * *", { id: "reconcile-orders" })
    async run() {
      await this.ordersSvc.reconcileAll();
    }
  }

  @Controller("/api/auth")
  @Injectable(saasAuth.token, OrderDomainService)
  class AuthController {
    constructor(
      private readonly auth: AuthServiceOf<typeof saasAuth>,
      private readonly ordersSvc: OrderDomainService,
    ) {}

    @Post(loginRoute)
    @saasHttpAuth.Public()
    async login(ctx: RouteContext<typeof loginRoute>) {
      // Note (0.0.5 bug): getRequestLogger(ctx) misses on validated RouteContext (HandlerInput wrapper);
      // fallback to structured logger (which reads traceId automatically via AsyncLocalStorage).
      const reqLog = getRequestLogger(ctx) ?? logger;
      reqLog.info("auth login attempt", {
        userId: ctx.valid.body.userId,
        password: ctx.valid.body.password,
      });
      const user = await this.ordersSvc.authenticate(
        ctx.valid.body.userId,
        ctx.valid.body.password,
      );
      if (!user) throw new BadRequestError("Invalid credentials");
      const out = await saasHttpAuth.login(ctx, this.auth, user.userId, {
        device: "web",
        data: {
          tenantId: user.tenantId,
          email: user.email,
          role: user.role as "member" | "admin",
        },
      });
      return { token: out.token, userId: user.userId, role: user.role };
    }
  }

  @Controller("/api/orders")
  @saasHttpAuth.RequireAuth()
  @Injectable(OrderDomainService)
  class OrdersController {
    constructor(private readonly ordersSvc: OrderDomainService) {}

    @Get("/")
    @saasHttpAuth.RequirePermissions(["orders:read"])
    async list(ctx: HttpContext) {
      const s = saasHttpAuth.requireSession(ctx);
      const als = getCurrentSession(saasAuth);
      const items = await this.ordersSvc.listOrdersCached(s.subjectId);
      return {
        tenantId: s.data.tenantId,
        alsMatch: als?.sessionId === s.sessionId,
        traceId: getRequestTrace(ctx)?.traceId ?? null,
        items,
      };
    }

    @Post(createOrderRoute)
    @saasHttpAuth.RequirePermissions(["orders:create"])
    @Idempotent({ ttl: 60_000 })
    async create(ctx: RouteContext<typeof createOrderRoute>) {
      const s = saasHttpAuth.requireSession(ctx);
      const discount = await this.ordersSvc.fetchPricingDiscount(ctx.valid.body.sku);
      const netAmount = Math.max(
        100,
        Math.round((ctx.valid.body.amountCents * (10_000 - discount.discountBps)) / 10_000),
      );
      const created = await this.ordersSvc.createOrderTx({
        userId: s.subjectId,
        tenantId: s.data.tenantId,
        email: s.data.email,
        sku: ctx.valid.body.sku,
        amountCents: netAmount,
        simulateFailure: ctx.valid.body.simulateFailure,
      });
      return { ...created, internalDebug: "must-be-stripped-by-typebox" };
    }

    @Post("/reconcile")
    @saasHttpAuth.RequirePermissions(["orders:reconcile"])
    async reconcile() {
      const count = await this.ordersSvc.reconcileAll();
      return { reconciledCount: count };
    }
  }

  const OpsController = defineController({ name: "OpsController", path: "/" }, (r) => {
    r.get("/metrics", () => {
      return new Response(prom.render(), {
        headers: { "content-type": PROMETHEUS_CONTENT_TYPE },
      });
    });
  });

  const app = await HttpFactory.create(
    defineModule({
      name: "FullstackSaasRoot",
      imports: [
        LoggerModule.forRoot(logger, { global: true }),
        ObservabilityModule.forRoot(prom, { autoInstrument: true }),
        DrizzleModule.forRoot({ db }),
        CacheModule.forRoot({
          global: true,
          local: { maxEntries: 256, defaultTtl: 10_000 },
          remote: { store: new MemoryStore({ maxEntries: 512 }) },
          singleflight: { enabled: true },
        }),
        AuthModule.forRoot({
          auth: saasAuth,
          mode: "stateful",
          global: true,
          resolveRoles: (_sub, s) => [s.data.role],
          resolvePermissions: (_sub, s) =>
            s.data.role === "admin"
              ? (["orders:*"] as const)
              : (["orders:read", "orders:create"] as const),
        }),
        HttpAuthModule.forRealm(saasAuth, {
          cookie: { name: "saas_sid", secret: "saas-hmac-cookie-secret-2026" },
        }),
        IdempotencyModule.forRoot({ global: true }),
        QueueModule.forRoot({
          global: true,
          driver: new MemoryQueueDriver(),
          autoStart: true,
        }),
        EmailModule.forRoot({
          global: true,
          transport: emailTransport,
          from: "billing@acme.test",
          templates: {
            "order-receipt": (d: { orderId: string; sku: string; amountCents: number }) => ({
              subject: `Receipt for ${d.orderId}`,
              html: `<p>Order <b>${escapeHtml(d.orderId)}</b> (${escapeHtml(d.sku)}): ${d.amountCents}</p>`,
              text: `Order ${d.orderId}: ${d.amountCents}`,
            }),
          },
        }),
        StorageModule.forRoot({
          global: true,
          default: "receipts",
          disks: {
            receipts: { driver: new LocalStorageDriver({ root: storageDir }) },
            scratch: { driver: new MemoryStorageDriver() },
          },
        }),
        ScheduleModule.forRoot({
          global: true,
          autoStart: false,
          lock: new MemoryScheduleLock({ ttlMs: 2_000 }),
        }),
        OpenApiModule.forRoot({
          title: "Sunx Fullstack SaaS API",
          version: "1.0.0",
        }),
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          timeout: 10_000,
          middleware: [
            httpLogging(logger, { ignore: (ctx) => ctx.path === "/metrics" }),
            helmet(),
            timing(),
            cors({ origin: "https://console.acme.test" }),
            health({ checks: { db: drizzleCheck(db) } }),
            bodyLimit({ maxBytes: 128 * 1024 }),
            rateLimit({ limit: 500, window: 60_000 }),
            etag(),
            IdempotencyMiddleware,
          ],
        }),
      ],
      providers: [
        OrderDomainService,
        FulfillmentProcessor,
        ReconciliationJobs,
        AuthController,
        OrdersController,
        OpsController,
      ],
    }),
    {
      logger,
      config: new SaasConfig({
        app: { name: "sunx-fullstack-saas" },
        billing: { currency: "USD" },
      }),
    },
  );

  return {
    app,
    db,
    prom,
    logMemory,
    emailTransport,
    OrderDomainService,
    Scheduler,
    StorageManager,
    getPricingHits: () => pricingHits,
    getReconciledCount: () => reconciledCount,
    generateSdk: async () => {
      const doc = (await (await app.inject("/openapi.json")).json()) as Parameters<
        typeof generateTypeScriptClient
      >[0];
      return generateTypeScriptClient(doc);
    },
    cleanup: () => {
      rmSync(storageDir, { recursive: true, force: true });
      db.close();
    },
  };
}

if (import.meta.main) {
  const ctx = await createFullstackSaasApp();
  const srv = await ctx.app.listen(Number(process.env.PORT ?? 3010));
  console.log("Fullstack SaaS API listening at", srv.url);
}
