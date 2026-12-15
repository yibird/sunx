import { describe, expect, it } from "bun:test";
import { createCache } from "@sunxjs/cache";
import { createApp, createEventBus, defineModule, Injectable } from "@sunxjs/core";
import {
  AUTH_EVENTS,
  AuthConfigurationError,
  AuthForbiddenError,
  AuthModule,
  AuthService,
  AuthUnauthenticatedError,
  createAuthService,
  defineAuth,
  definePolicy,
  getCurrentSession,
  matchPermission,
  requireCurrentSession,
  runWithAuthContext,
  type AuthServiceOf,
  type SessionOf,
} from "../index.ts";
import { createTestAuth } from "../src/testing/contracts.ts";

describe("@sunxjs/auth core AuthService, RBAC, and DI", () => {
  const userAuth = defineAuth({
    realm: "user",
    roles: ["member", "vip", "admin"] as const,
    permissions: ["order:read", "order:write", "order:*", "billing:export"] as const,
    devices: ["web", "ios", "android"] as const,
  }).withData<{ readonly tenantId: string }>();

  const adminAuth = defineAuth({
    realm: "admin",
    roles: ["operator", "super_admin"] as const,
    permissions: ["tenant:manage", "audit:read"] as const,
    devices: ["console"] as const,
  });

  it("supports stateful login, verify, sliding activeTimeout renewal, and exact expired/inactive reasons", async () => {
    const events: Array<{ readonly name: string; readonly payload: unknown }> = [];
    const eventBus = createEventBus();
    for (const evt of Object.values(AUTH_EVENTS)) {
      eventBus.on(evt, (payload) => {
        events.push({ name: evt, payload });
      });
    }

    const harness = createTestAuth({
      auth: userAuth,
      ttl: 60 * 60_000,
      activeTimeout: 10 * 60_000,
      renewThrottle: 2 * 60_000,
      tokenPrefix: "sxa_",
      eventBus,
    });

    const loginRes = await harness.service.login("u-100", {
      device: "web",
      data: { tenantId: "t-1" },
    });
    expect(loginRes.token.startsWith("sxa_")).toBe(true);
    expect(loginRes.session.subjectId).toBe("u-100");
    expect(loginRes.session.data.tenantId).toBe("t-1");
    expect(events.some((e) => e.name === AUTH_EVENTS.SessionLoggedIn)).toBe(true);

    // Within throttle window (1m < 2m): verifies without renewing
    harness.advanceTime(60_000);
    const v1 = await harness.service.verifyDetailed(loginRes.token);
    expect(v1.renewed).toBe(false);

    // Past throttle window (5m > 2m, < 10m): triggers sliding renewal
    harness.advanceTime(4 * 60_000);
    const v2 = await harness.service.verifyDetailed(loginRes.token);
    expect(v2.renewed).toBe(true);
    expect(v2.session.lastActiveAt).toBe(harness.now());
    expect(events.some((e) => e.name === AUTH_EVENTS.SessionRenewed)).toBe(true);

    // Advance 11m without activity -> exact reason "inactive"
    harness.advanceTime(11 * 60_000);
    await expect(harness.service.verify(loginRes.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "inactive",
      realm: "user",
    });

    // Absolute TTL expiry test (without activeTimeout) -> exact reason "expired"
    const login2 = await harness.service.login("u-200", {
      device: "ios",
      ttl: 5 * 60_000,
      activeTimeout: 5 * 60_000,
      data: { tenantId: "t-2" },
    });
    harness.advanceTime(5 * 60_000 + 1);
    await expect(harness.service.verify(login2.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "expired",
      realm: "user",
    });

    await harness.service.close();
  });

  it("enforces replace-same-device, replace-all, maxSessions eviction, and kickout without tombstone probing leak", async () => {
    const harness = createTestAuth({
      auth: userAuth,
      concurrency: { policy: "replace-same-device", maxSessions: 2 },
    });

    const web1 = await harness.service.login("u-1", {
      device: "web",
      data: { tenantId: "t-1" },
    });
    harness.advanceTime(100);
    const ios1 = await harness.service.login("u-1", {
      device: "ios",
      data: { tenantId: "t-1" },
    });
    harness.advanceTime(100);

    // New web login replaces web1 (same device), keeps ios1 active
    const web2 = await harness.service.login("u-1", {
      device: "web",
      data: { tenantId: "t-1" },
    });
    expect(web2.replacedSessionIds).toEqual([web1.session.sessionId]);
    await expect(harness.service.verify(web1.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "replaced",
    });
    expect((await harness.service.verify(ios1.token)).sessionId).toBe(ios1.session.sessionId);

    // Security check: forged secret with web1's sessionId must NOT leak "replaced" status!
    const forgedToken = `${web1.session.sessionId}.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`;
    await expect(harness.service.verify(forgedToken)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "invalid_token",
    });

    // Adding a 3rd device (android) exceeds maxSessions=2 -> evicts oldest remaining (ios1)
    harness.advanceTime(100);
    const android1 = await harness.service.login("u-1", {
      device: "android",
      data: { tenantId: "t-1" },
    });
    expect(android1.replacedSessionIds).toEqual([ios1.session.sessionId]);
    await expect(harness.service.verify(ios1.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "replaced",
    });

    // Kickout android device explicitly -> exact reason "kicked"
    const kickedCount = await harness.service.kickout("u-1", { device: "android" });
    expect(kickedCount).toBe(1);
    await expect(harness.service.verify(android1.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "kicked",
    });

    // Update session data & listSessions
    const updated = await harness.service.updateSessionData(web2.session.sessionId, {
      tenantId: "t-99",
    });
    expect(updated?.data.tenantId).toBe("t-99");
    const activeList = await harness.service.listSessions("u-1");
    expect(activeList.map((s) => s.sessionId)).toEqual([web2.session.sessionId]);

    // Logout removes session cleanly
    expect(await harness.service.logoutByToken(web2.token)).toBe(true);
    await expect(harness.service.verify(web2.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "invalid_token",
    });

    // replace-all policy test
    const singleHarness = createTestAuth({
      auth: userAuth,
      concurrency: { policy: "replace-all" },
    });
    const sA = await singleHarness.service.login("u-solo", {
      device: "web",
      data: { tenantId: "t-1" },
    });
    const sB = await singleHarness.service.login("u-solo", {
      device: "ios",
      data: { tenantId: "t-1" },
    });
    expect(sB.replacedSessionIds).toEqual([sA.session.sessionId]);
    await expect(singleHarness.service.verify(sA.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "replaced",
    });

    await harness.service.close();
    await singleHarness.service.close();
  });

  it("supports stateless jwt mode and hybrid-jwt mode with kickout & activeTimeout", async () => {
    const secret = "jwt-mode-secret-key-2026-32-bytes";
    let now = 1_700_000_000_000;
    const clock = { now: () => now };

    // Pure stateless JWT
    const jwtSvc = createAuthService({
      auth: userAuth,
      mode: "jwt",
      ttl: 5 * 60_000,
      jwt: { secret, issuer: "sunx" },
      clock,
    });
    const jwtLogin = await jwtSvc.login("u-jwt", { device: "web", data: { tenantId: "t-jwt" } });
    const jwtSession = await jwtSvc.verify(jwtLogin.token);
    expect(jwtSession.subjectId).toBe("u-jwt");
    expect(jwtSession.data.tenantId).toBe("t-jwt");

    await expect(jwtSvc.kickout("u-jwt")).rejects.toThrow(AuthConfigurationError);
    now += 6 * 60_000;
    await expect(jwtSvc.verify(jwtLogin.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "expired",
    });

    // Hybrid JWT: signed JWT + server-side kickout & activeTimeout
    now = 1_700_000_000_000;
    const hybrid = createTestAuth({
      auth: userAuth,
      mode: "hybrid-jwt",
      ttl: 60 * 60_000,
      activeTimeout: 10 * 60_000,
      jwt: { secret, issuer: "sunx" },
    });
    const hLogin = await hybrid.service.login("u-hyb", {
      device: "web",
      data: { tenantId: "t-h" },
    });
    expect(hLogin.token.split(".").length).toBe(3);
    expect((await hybrid.service.verify(hLogin.token)).subjectId).toBe("u-hyb");
    expect(await hybrid.service.kickout("u-hyb")).toBe(1);
    await expect(hybrid.service.verify(hLogin.token)).rejects.toMatchObject({
      name: "AuthUnauthenticatedError",
      reason: "kicked",
    });

    await jwtSvc.close();
    await hybrid.service.close();
  });

  it("evaluates wildcard RBAC, orRole fallback, @sunxjs/cache permission caching, and resource policies", async () => {
    // Wildcard matcher edge cases & privilege escalation protection
    expect(matchPermission("*", "order:read")).toBe(true);
    expect(matchPermission("order:*", "order:read")).toBe(true);
    expect(matchPermission("order:*", "order:item:delete")).toBe(true);
    expect(matchPermission("order:*", "orders:read")).toBe(false);
    expect(matchPermission("*:read", "order:read")).toBe(true);
    expect(matchPermission("*:read", "system:secret:read")).toBe(false);
    expect(matchPermission("**:read", "system:secret:read")).toBe(true);
    expect(matchPermission("order:read*", "order:readonly")).toBe(true);
    // Crucial security rule: concrete granted perm never satisfies wildcard required perm
    expect(matchPermission("order:read", "order:*")).toBe(false);
    expect(matchPermission("order:*", "order:*")).toBe(true);

    const cache = await createCache({ namespace: "auth-rbac-test" });
    let roleFetches = 0;
    let permFetches = 0;
    const dbRoles: Record<string, readonly ("member" | "vip" | "admin")[]> = {
      "u-member": ["member"],
      "u-admin": ["admin"],
    };
    const dbPerms: Record<string, readonly string[]> = {
      "u-member": ["order:*"],
      "u-admin": [],
    };

    const harness = createTestAuth({
      auth: userAuth,
      resolveRoles: (id) => {
        roleFetches++;
        return dbRoles[id] ?? [];
      },
      resolvePermissions: (id) => {
        permFetches++;
        return dbPerms[id] ?? [];
      },
      permissionCache: { cache, ttl: 5 * 60_000 },
    });

    const memberSession = (await harness.service.login("u-member", { data: { tenantId: "t-1" } }))
      .session;
    const adminSession = (await harness.service.login("u-admin", { data: { tenantId: "t-1" } }))
      .session;

    expect(await harness.service.hasPermission(memberSession, "order:read")).toBe(true);
    expect(await harness.service.hasPermission(memberSession, ["order:read", "order:write"])).toBe(
      true,
    );
    expect(permFetches).toBe(1); // Second call served from @sunxjs/cache!

    // orRole bypass: admin has no explicit billing:export perm, but orRole: "admin" grants access
    expect(
      await harness.service.hasPermission(adminSession, "billing:export", { orRole: "admin" }),
    ).toBe(true);
    await expect(
      harness.service.requirePermissions(memberSession, "billing:export", { orRole: "admin" }),
    ).rejects.toMatchObject({
      name: "AuthForbiddenError",
      reason: "missing_permission",
      missingPermissions: ["billing:export"],
    });

    // Invalidate cache after role upgrade
    dbRoles["u-member"] = ["member", "vip"];
    await harness.service.invalidateAuthorizationCache("u-member");
    expect(await harness.service.hasRole(memberSession, "vip")).toBe(true);
    expect(roleFetches).toBeGreaterThanOrEqual(2);

    // Resource Policy
    const ownOrderPolicy = definePolicy<SessionOf<typeof userAuth>, { readonly ownerId: string }>(
      "order:owner",
      (session, order) => session.subjectId === order.ownerId,
    );
    expect(await harness.service.can(memberSession, ownOrderPolicy, { ownerId: "u-member" })).toBe(
      true,
    );
    await expect(
      harness.service.authorize(memberSession, ownOrderPolicy, { ownerId: "u-other" }),
    ).rejects.toThrow(AuthForbiddenError);

    await harness.service.close();
    await cache.close();
  });

  it("supports multi-realm AuthModule DI isolation and realm-scoped AsyncLocalStorage context", async () => {
    @Injectable(userAuth.token, adminAuth.token)
    class DualRealmFacade {
      constructor(
        readonly users: AuthServiceOf<typeof userAuth>,
        readonly admins: AuthServiceOf<typeof adminAuth>,
      ) {}
    }

    const AppModule = defineModule({
      name: "AppModule",
      imports: [
        AuthModule.forRealm(userAuth, { ttl: 60 * 60_000 }),
        AuthModule.forRealm(adminAuth, { ttl: 30 * 60_000 }),
      ],
      providers: [DualRealmFacade],
      exports: [DualRealmFacade],
    });

    const app = createApp(AppModule);
    await app.init();
    try {
      const facade = app.get(DualRealmFacade);
      const uLogin = await facade.users.login("42", { data: { tenantId: "t-u" } });
      const aLogin = await facade.admins.login("42", { device: "console" });

      // Cross-realm tokens are strictly rejected
      await expect(facade.admins.verify(uLogin.token)).rejects.toThrow(AuthUnauthenticatedError);
      await expect(facade.users.verify(aLogin.token)).rejects.toThrow(AuthUnauthenticatedError);

      // Realm-scoped ALS context isolates user & admin sessions simultaneously
      runWithAuthContext(uLogin.session, () => {
        expect(getCurrentSession(userAuth)?.subjectId).toBe("42");
        expect(getCurrentSession(adminAuth)).toBeUndefined();
        runWithAuthContext(aLogin.session, () => {
          expect(requireCurrentSession(userAuth).realm).toBe("user");
          expect(requireCurrentSession(adminAuth).realm).toBe("admin");
        });
        expect(getCurrentSession(adminAuth)).toBeUndefined();
      });
    } finally {
      await app.close();
    }

    // Also verify single-realm AuthModule.forRoot + forRootAsync
    const SingleModule = defineModule({
      name: "SingleModule",
      imports: [
        AuthModule.forRootAsync({
          auth: userAuth,
          useFactory: () => ({ ttl: 2 * 60 * 60_000 }),
        }),
      ],
    });
    const singleApp = createApp(SingleModule);
    await singleApp.init();
    try {
      const byClass = singleApp.get(AuthService);
      const byToken = singleApp.get(userAuth.token);
      expect(Object.is(byClass, byToken)).toBe(true);
      expect(byClass.realm).toBe("user");
      expect(byClass.ttlMs).toBe(2 * 60 * 60_000);
    } finally {
      await singleApp.close();
    }

    // Duration strings are rejected; numeric milliseconds are required
    expect(() => AuthModule.forRealm(userAuth, { ttl: "7d" as unknown as number })).toThrow(
      AuthConfigurationError,
    );
    expect(() =>
      AuthModule.forRealm(userAuth, { activeTimeout: "30m" as unknown as number }),
    ).toThrow(AuthConfigurationError);
    expect(() =>
      AuthModule.forRealm(userAuth, { renewThrottle: "1m" as unknown as number }),
    ).toThrow(AuthConfigurationError);
  });
});
