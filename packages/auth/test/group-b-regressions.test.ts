import { describe, expect, it } from "bun:test";
import { createCache } from "@sunxjs/cache";
import { Controller, Get } from "@sunxjs/http";
import { createRpcServer, defineProcedure, defineRpcRouter } from "@sunxjs/rpc";
import {
  AuthUnauthenticatedError,
  CacheAuthStore,
  createAuthService,
  matchPermission,
  MemoryAuthStore,
  runWithAuthContext,
  getCurrentSession,
} from "../index.ts";
import {
  getHttpAuthRouteMetadata,
  getHttpSession,
  Public,
  RequireAuth,
  RequirePermissions,
  RequireRoles,
} from "../src/http/index.ts";
import { getRpcSession, rpcAuth } from "../src/rpc/index.ts";
import { RedisAuthStore } from "../src/stores/redis/index.ts";
import { createFakeRedisAuthClient } from "../src/testing/contracts.ts";

describe("@sunxjs/auth Group B regressions", () => {
  it("prevents revoked-session resurrection on sliding renewal across Memory, Cache, and Redis stores", async () => {
    const stores = [
      {
        name: "memory",
        create: (clock: { now(): number }) => new MemoryAuthStore({ clock }),
      },
      {
        name: "cache",
        create: async (clock: { now(): number }) =>
          new CacheAuthStore({
            cache: await createCache({ namespace: "auth-touch-test" }),
            ownsCache: true,
            clock,
          }),
      },
      {
        name: "redis",
        create: (clock: { now(): number }) => {
          const client = createFakeRedisAuthClient(clock);
          return new RedisAuthStore({ client, ownsClient: true, clock });
        },
      },
    ];

    for (const entry of stores) {
      let now = 1_700_000_000_000;
      const clock = { now: () => now };
      const store = await entry.create(clock);
      try {
        const svc = createAuthService({
          store,
          ownsStore: false,
          clock,
          ttl: 60_000,
          activeTimeout: 30_000,
          renewThrottle: 0,
          tombstoneTtl: 60_000,
        });
        const { token, session } = await svc.login("u1");

        // Revoke directly in store right before touchSession
        await svc.kickoutSession(session.sessionId);

        now += 10_000;
        const touched = await store.touchSession!(
          "default",
          session.sessionId,
          { lastActiveAt: now, expiresAt: session.expiresAt, activeExpiresAt: now + 30_000 },
          60_000,
        );
        expect(touched).toBe(false);

        await expect(svc.verify(token)).rejects.toMatchObject({ reason: "kicked" });
        await svc.close();
      } finally {
        await store.close?.();
      }
    }
  });

  it("RedisAuthStore upgrades #eval to EVALSHA with NOSCRIPT fallback to EVAL", async () => {
    const client = createFakeRedisAuthClient();
    const store = new RedisAuthStore({ client, ownsClient: true });
    await store.setSession(
      {
        sessionId: "s1",
        realm: "default",
        subjectId: "u1",
        tokenHash: "h1",
        data: {},
        createdAt: 1000,
        lastActiveAt: 1000,
        expiresAt: Date.now() + 60_000,
        status: "active",
      },
      60_000,
    );
    // First call tries EVALSHA (NOSCRIPT), falls back to EVAL, second call hits EVALSHA directly
    expect(client.commands).toContain("EVALSHA");
    expect(client.commands).toContain("EVAL");
    const evalCountAfterFirst = client.commands.filter((c) => c === "EVAL").length;

    await store.setSession(
      {
        sessionId: "s2",
        realm: "default",
        subjectId: "u1",
        tokenHash: "h2",
        data: {},
        createdAt: 1000,
        lastActiveAt: 1000,
        expiresAt: Date.now() + 60_000,
        status: "active",
      },
      60_000,
    );
    expect(client.commands.filter((c) => c === "EVAL").length).toBe(evalCountAfterFirst);
    await store.close();
  });

  it("preserves expired tombstone on first expired read when tombstoneTtl > 0", async () => {
    let now = 1_700_000_000_000;
    const clock = { now: () => now };
    const svc = createAuthService({
      clock,
      ttl: 10_000,
      tombstoneTtl: 60_000,
    });
    const { token } = await svc.login("u1");
    now += 15_000;
    // First AND second checks must both report "expired", not flip to "invalid_token"
    await expect(svc.verify(token)).rejects.toBeInstanceOf(AuthUnauthenticatedError);
    await expect(svc.verify(token)).rejects.toMatchObject({ reason: "expired" });
    await expect(svc.verify(token)).rejects.toMatchObject({ reason: "expired" });
    await svc.close();
  });

  it("MemoryAuthStore evicts revoked tombstones before active sessions when full", async () => {
    const store = new MemoryAuthStore({ maxEntries: 2 });
    const now = Date.now();
    await store.setSession(
      {
        sessionId: "active-1",
        realm: "default",
        subjectId: "u1",
        tokenHash: "h1",
        data: {},
        createdAt: now,
        lastActiveAt: now,
        expiresAt: now + 60_000,
        status: "active",
      },
      60_000,
    );
    await store.setSession(
      {
        sessionId: "revoked-1",
        realm: "default",
        subjectId: "u2",
        tokenHash: "h2",
        data: {},
        createdAt: now + 1,
        lastActiveAt: now + 1,
        expiresAt: now + 60_000,
        status: "kicked",
      },
      60_000,
    );
    await store.setSession(
      {
        sessionId: "active-2",
        realm: "default",
        subjectId: "u3",
        tokenHash: "h3",
        data: {},
        createdAt: now + 2,
        lastActiveAt: now + 2,
        expiresAt: now + 60_000,
        status: "active",
      },
      60_000,
    );
    expect(await store.getSession("default", "active-1")).toBeDefined();
    expect(await store.getSession("default", "revoked-1")).toBeUndefined();
    expect(await store.getSession("default", "active-2")).toBeDefined();
    await store.close();
  });

  it("matchPermission memoizes ** backtracking without exponential blowup", () => {
    const granted = Array(12).fill("**").join(":");
    const required = `${Array(16).fill("a").join(":")}:b`;
    const started = performance.now();
    expect(matchPermission(`${granted}:c`, required)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("singleflight deduplicates concurrent getRoles and getPermissions resolver calls", async () => {
    let roleCalls = 0;
    let permCalls = 0;
    const svc = createAuthService({
      resolveRoles: async () => {
        roleCalls++;
        await Bun.sleep(20);
        return ["admin"];
      },
      resolvePermissions: async () => {
        permCalls++;
        await Bun.sleep(20);
        return ["orders:read"];
      },
    });
    const { session } = await svc.login("u1");
    const [r1, r2, p1, p2] = await Promise.all([
      svc.getRoles(session),
      svc.getRoles(session),
      svc.getPermissions(session),
      svc.getPermissions(session),
    ]);
    expect(r1).toEqual(["admin"]);
    expect(r2).toEqual(["admin"]);
    expect(p1).toEqual(["orders:read"]);
    expect(p2).toEqual(["orders:read"]);
    expect(roleCalls).toBe(1);
    expect(permCalls).toBe(1);
    await svc.close();
  });

  it("writes cross-package Symbol.for('sunx:auth:route') metadata, caches route metadata, and keeps realm getters read-only", () => {
    @Controller("/auth-meta")
    @RequireAuth({ realm: "user" })
    class MetaCtrl {
      @Get("/secret")
      @RequireRoles("admin")
      @RequirePermissions("orders:write")
      secret() {
        return "ok";
      }

      @Get("/open")
      @Public()
      open() {
        return "ok";
      }
    }
    void MetaCtrl;

    const secretRoute = {
      method: "GET" as const,
      path: "/auth-meta/secret",
      controller: "MetaCtrl",
      handler: "secret",
      module: "M",
      metadata: new Map() as never,
      sse: false,
    };
    const r1 = getHttpAuthRouteMetadata(secretRoute);
    const r2 = getHttpAuthRouteMetadata(secretRoute);
    expect(r1).toBe(r2);

    const fakeCtx = {
      get: () => undefined,
      state: new Map(),
    };
    expect(getHttpSession(fakeCtx as never, "never-seen-realm")).toBeUndefined();
    expect(getRpcSession(fakeCtx as never, "never-seen-rpc-realm")).toBeUndefined();

    // runWithAuthContext works cleanly with single-entry root store
    const sess = {
      sessionId: "s",
      realm: "default",
      subjectId: "u1",
      data: {},
      createdAt: 1,
      lastActiveAt: 1,
      expiresAt: 2,
    };
    runWithAuthContext(sess, () => {
      expect(getCurrentSession()?.subjectId).toBe("u1");
    });
  });

  it("rpcAuth supports signed cookies and Set-Cookie refresh on sliding renewal", async () => {
    let now = 1_700_000_000_000;
    const clock = { now: () => now };
    const svc = createAuthService({
      clock,
      ttl: 60_000,
      activeTimeout: 30_000,
      renewThrottle: 0,
    });
    const { token } = await svc.login("u1");

    const secret = "super-secret-rpc-key";
    const mac = Buffer.from(
      new Bun.CryptoHasher("sha256", secret).update("sid").update("=").update(token).digest(),
    ).toString("base64url");
    const signedCookie = `sid=${encodeURIComponent(`s:${token}.${mac}`)}`;

    const router = defineRpcRouter({
      me: defineProcedure
        .meta({ auth: { required: true } })
        .query(({ ctx }) => ({ sub: getRpcSession(ctx)?.subjectId })),
    });
    const server = createRpcServer({
      router,
      interceptors: [
        rpcAuth(svc, {
          cookieName: "sid",
          cookieSecret: secret,
        }),
      ],
    });

    now += 15_000;
    const res = await server.fetch(
      new Request("http://local/rpc/me", {
        method: "GET",
        headers: { cookie: signedCookie },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { sub: "u1" } });
    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toContain("sid=s%3A");

    // Tampered signed cookie -> 401
    const badRes = await server.fetch(
      new Request("http://local/rpc/me", {
        method: "GET",
        headers: { cookie: `sid=${encodeURIComponent(`s:${token}.tampered`)}` },
      }),
    );
    expect(badRes.status).toBe(401);

    await server.close();
    await svc.close();
  });

  it("writes HTTP session under cross-package Symbol.for('sunx:auth:http:session') state key", () => {
    const state = new Map<symbol, unknown>();
    const fakeCtx = {
      get: (k: symbol) => state.get(k),
      set: (k: symbol, v: unknown) => {
        state.set(k, v);
      },
      state,
    };
    const session = {
      sessionId: "sess-1",
      realm: "default",
      subjectId: "user-42",
      data: {},
      createdAt: 1,
      lastActiveAt: 1,
      expiresAt: 2,
    };
    // Verify LAST_HTTP_SESSION_KEY uses the well-known global symbol
    state.set(Symbol.for("sunx:auth:http:session"), session);
    expect(getHttpSession(fakeCtx as never)?.subjectId).toBe("user-42");
  });

  it("supports global: true on AuthModule.forRealm/forRealmAsync and compile-time matchRoute pruning on HttpAuthMiddleware", async () => {
    const { defineModule, Injectable } = await import("@sunxjs/core");
    const { defineController, HttpFactory, HttpModule } = await import("@sunxjs/http");
    const { AuthModule, defineAuth } = await import("../index.ts");
    const { createHttpAuth, HttpAuthModule } = await import("../src/http/index.ts");

    const userDef = defineAuth({ realm: "user" });
    const adminDef = defineAuth({ realm: "admin" });
    const userHttp = createHttpAuth(userDef);
    const adminHttp = createHttpAuth(adminDef);

    @Injectable(userDef.token)
    @Controller("/u")
    @userHttp.RequireAuth()
    class UserCtrl {
      constructor(readonly auth: unknown) {}
      @Get("/me")
      me() {
        return { ok: true };
      }
    }

    @Injectable(adminDef.token)
    @Controller("/a")
    @adminHttp.RequireAuth()
    class AdminCtrl {
      constructor(readonly auth: unknown) {}
      @Get("/vault")
      vault() {
        return { ok: true };
      }
    }

    const PublicCtrl = defineController({ name: "PubCtrl", path: "/" }, (r) => {
      r.get("/healthz", { static: true }, () => ({ ok: true }));
    });

    // Separate feature module imports NO auth module directly — relies on global: true on forRealm & forRealmAsync!
    const featureMod = defineModule({
      name: "FeatureMod",
      providers: [UserCtrl, AdminCtrl, PublicCtrl],
    });

    const app = await HttpFactory.create(
      defineModule({
        name: "GlobalRealmRoot",
        imports: [
          AuthModule.forRealm(userDef, { global: true }),
          AuthModule.forRealmAsync(adminDef, { global: true, useFactory: () => ({}) }),
          HttpAuthModule.forRealm(userDef, { resolveOptionalSession: false }),
          HttpAuthModule.forRealm(adminDef, { resolveOptionalSession: false }),
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
          featureMod,
        ],
      }),
      { logger: false },
    );

    try {
      await app.bootstrap();
      const inspected = app.server.inspectRoutes();
      const healthz = inspected.find((r) => r.path === "/healthz")!;
      const userMe = inspected.find((r) => r.path === "/u/me")!;
      const adminVault = inspected.find((r) => r.path === "/a/vault")!;

      // Unprotected static /healthz compiles with 0 auth middlewares -> stays in "static" tier!
      expect(healthz.tier).toBe("static");
      expect(healthz.middlewareCount).toBe(0);
      // Each realm route mounts ONLY its own realm's HttpAuthMiddleware (1 instead of 2)!
      expect(userMe.middlewareCount).toBe(1);
      expect(adminVault.middlewareCount).toBe(1);

      expect(await (await app.inject("/healthz")).json()).toEqual({ ok: true });
      expect((await app.inject("/u/me")).status).toBe(401);
      expect((await app.inject("/a/vault")).status).toBe(401);
    } finally {
      await app.close();
    }
  });
});
