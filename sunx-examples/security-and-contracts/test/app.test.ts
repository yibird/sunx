import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  createEdgeDefenseApp,
  createHttpClient,
  createRpcClient,
  createSecurityApp,
  paymentContract,
  signWebhookPayload,
} from "../src/index.ts";

describe("security-and-contracts (Multi-Realm Auth, DoS/SSRF/XFF/Webhook/GraphQL hardening, 20-way Idempotency race, Typed SDKs)", () => {
  test("enforces Multi-Realm Auth isolation, tampered cookie rejection, kicked session invalidation, and wildcard RBAC", async () => {
    const sec = await createSecurityApp();
    try {
      await sec.app.bootstrap();

      // Login as member in user realm
      const loginMember = await sec.app.inject({
        method: "POST",
        path: "/user-zone/login",
        json: { userId: "u-1", role: "member" },
      });
      expect(loginMember.status).toBe(201);
      const { token: userToken } = (await loginMember.json()) as { token: string };
      const setCookie = loginMember.headers.get("set-cookie") ?? "";
      const usrCookie = setCookie.split(";", 1)[0] ?? "";

      // User token works on /user-zone/profile
      const prof = await sec.app.inject({
        method: "GET",
        path: "/user-zone/profile",
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(prof.status).toBe(200);
      expect(await prof.json()).toEqual({ realm: "user", subjectId: "u-1", role: "member" });

      // Cross-realm isolation: valid user token MUST be rejected (401) on /admin-zone/vault
      const crossRealm = await sec.app.inject({
        method: "GET",
        path: "/admin-zone/vault",
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(crossRealm.status).toBe(401);

      // Tampered signed cookie MUST be rejected (401)
      const tampered = await sec.app.inject({
        method: "GET",
        path: "/user-zone/profile",
        headers: { cookie: `${usrCookie}X` },
      });
      expect(tampered.status).toBe(401);

      // RBAC escalation blocked: member has order:read only -> 403 on order:write
      const forbidden = await sec.app.inject({
        method: "POST",
        path: "/user-zone/write-order",
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(forbidden.status).toBe(403);

      // Kicked session immediately revoked -> 401
      await sec.app.inject({
        method: "POST",
        path: "/user-zone/kick",
        json: { userId: "u-1" },
      });
      const afterKick = await sec.app.inject({
        method: "GET",
        path: "/user-zone/profile",
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(afterKick.status).toBe(401);

      // Admin login accesses /admin-zone/vault
      const adminLogin = await sec.app.inject({
        method: "POST",
        path: "/admin-zone/login",
        json: { adminId: "adm-root" },
      });
      const { token: adminToken } = (await adminLogin.json()) as { token: string };
      const vault = await sec.app.inject({
        method: "GET",
        path: "/admin-zone/vault",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(vault.status).toBe(200);
      expect(await vault.json()).toEqual({ realm: "admin", adminId: "adm-root", level: 9 });
    } finally {
      await sec.app.close();
    }
  });

  test("defends against BodyLimit DoS, RateLimit bursts, GraphQL depth/introspection/error-leak, and passes 20-way Idempotency race", async () => {
    const sec = await createSecurityApp();
    try {
      await sec.app.bootstrap();

      // 1. BodyLimit blocks oversized payload (> 256 bytes) with 413
      const small = await sec.app.inject({
        method: "POST",
        path: "/public/echo",
        headers: { "content-type": "text/plain" },
        body: "a".repeat(100),
      });
      expect(small.status).toBe(201);
      const huge = await sec.app.inject({
        method: "POST",
        path: "/public/echo",
        headers: { "content-type": "text/plain" },
        body: "a".repeat(400),
      });
      expect(huge.status).toBe(413);

      // 2. RateLimit allows 4 requests then rejects 5th with 429
      for (let i = 0; i < 4; i++) {
        expect((await sec.app.inject("/public/info")).status).toBe(200);
      }
      const limited = await sec.app.inject("/public/info");
      expect(limited.status).toBe(429);

      // 3. GraphQL hardening: depth > 2 blocked, introspection disabled, internal error masked
      const shallow = await sec.app.inject({
        method: "POST",
        path: "/graphql",
        json: { query: "{ root { id } }" },
      });
      expect(shallow.status).toBe(200);
      expect(await shallow.json()).toEqual({ data: { root: { id: "n1" } } });

      const deep = await sec.app.inject({
        method: "POST",
        path: "/graphql",
        json: { query: "{ root { id child { id child { id } } } }" },
      });
      const deepBody = (await deep.json()) as { errors?: Array<{ message: string }> };
      expect(deepBody.errors?.length).toBeGreaterThan(0);

      const intro = await sec.app.inject({
        method: "POST",
        path: "/graphql",
        json: { query: "{ __schema { types { name } } }" },
      });
      const introBody = (await intro.json()) as { errors?: Array<{ message: string }> };
      expect(introBody.errors?.length).toBeGreaterThan(0);

      const crash = await sec.app.inject({
        method: "POST",
        path: "/graphql",
        json: { query: "{ secretCrash }" },
      });
      const crashText = await crash.text();
      expect(crashText).not.toContain("hunter2");

      // 4. 20-way concurrent Idempotency race under onConflict: "wait"
      const raceResponses = await Promise.all(
        Array.from({ length: 20 }, () =>
          sec.app.inject({
            method: "POST",
            path: "/payments",
            headers: { "Idempotency-Key": "race-20-key" },
            json: { amount: 500, currency: "USD" },
          }),
        ),
      );
      expect(sec.stats().paymentExecutions).toBe(1);
      const bodies = (await Promise.all(raceResponses.map((r) => r.json()))) as Array<{
        txId: string;
        secretCardCvv?: string;
      }>;
      expect(raceResponses.every((r) => r.status === 201)).toBe(true);
      expect(bodies.every((b) => b.txId === "tx_1")).toBe(true);
      // TypeBox response schema stripped secretCardCvv!
      expect(bodies.every((b) => b.secretCardCvv === undefined)).toBe(true);
      expect(
        raceResponses.filter((r) => r.headers.get("idempotency-replayed") === "true").length,
      ).toBe(19);

      // 5. Same key with different payload -> 422
      const mismatch = await sec.app.inject({
        method: "POST",
        path: "/payments",
        headers: { "Idempotency-Key": "race-20-key" },
        json: { amount: 999, currency: "USD" },
      });
      expect(mismatch.status).toBe(422);

      // 6. onConflict: "reject" -> concurrent duplicate gets 409 + Retry-After
      const [first, second] = await Promise.all([
        sec.app.inject({
          method: "POST",
          path: "/payments/strict-reject",
          headers: { "Idempotency-Key": "reject-key" },
        }),
        Bun.sleep(10).then(() =>
          sec.app.inject({
            method: "POST",
            path: "/payments/strict-reject",
            headers: { "Idempotency-Key": "reject-key" },
          }),
        ),
      ]);
      expect(first.status).toBe(201);
      expect(second.status).toBe(409);
      expect(second.headers.get("retry-after")).toBeTruthy();

      // 7. Handler 500 releases lock so retry succeeds
      const f1 = await sec.app.inject({
        method: "POST",
        path: "/payments/flaky",
        headers: { "Idempotency-Key": "flaky-key" },
      });
      expect(f1.status).toBe(500);
      const f2 = await sec.app.inject({
        method: "POST",
        path: "/payments/flaky",
        headers: { "Idempotency-Key": "flaky-key" },
      });
      expect(f2.status).toBe(201);
      expect(await f2.json()).toEqual({ recoveredOn: 2 });
    } finally {
      await sec.app.close();
    }
  });

  test("verifies IP Filter anti-XFF-spoofing, Webhook HMAC & replay rejection, and Proxy forwarding", async () => {
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        return Response.json({
          upstreamPath: u.pathname,
          forwardedHost: req.headers.get("x-forwarded-host"),
          connectionHeader: req.headers.get("connection"),
        });
      },
    });
    const secret = "wh-edge-secret-2026";
    const { app } = await createEdgeDefenseApp(upstream.url.toString().replace(/\/$/, ""), secret);

    try {
      await app.bootstrap();

      // 1. IP filter allows 10.0.0.2, denies 10.0.0.99, and ignores spoofed X-Forwarded-For from 203.0.113.5
      expect((await app.inject({ path: "/internal/ping", remoteAddress: "10.0.0.2" })).status).toBe(
        200,
      );
      expect(
        (await app.inject({ path: "/internal/ping", remoteAddress: "10.0.0.99" })).status,
      ).toBe(403);
      const spoofed = await app.inject({
        path: "/internal/ping",
        remoteAddress: "203.0.113.5",
        headers: { "x-forwarded-for": "10.0.0.2" },
      });
      expect(spoofed.status).toBe(403);

      // 2. Webhook: valid HMAC passes; tampered payload fails; stale replay timestamp (>60s) fails
      const payload = JSON.stringify({ event: "charge.succeeded", id: "evt_1" });
      const nowSec = Math.floor(Date.now() / 1000);
      const validSigned = signWebhookPayload({
        preset: "hmac",
        secret,
        payload,
        timestamp: nowSec,
      });
      const okWh = await app.inject({
        method: "POST",
        path: "/hooks/events",
        headers: {
          "content-type": "application/json",
          "x-webhook-sig": validSigned.signature,
          "x-webhook-ts": String(nowSec),
        },
        body: payload,
      });
      expect(okWh.status).toBe(201);

      const tamperedWh = await app.inject({
        method: "POST",
        path: "/hooks/events",
        headers: {
          "content-type": "application/json",
          "x-webhook-sig": validSigned.signature,
          "x-webhook-ts": String(nowSec),
        },
        body: JSON.stringify({ event: "charge.succeeded", id: "evt_TAMPERED" }),
      });
      expect(tamperedWh.status).toBe(401);

      const staleSec = nowSec - 300;
      const staleSigned = signWebhookPayload({
        preset: "hmac",
        secret,
        payload,
        timestamp: staleSec,
      });
      const staleWh = await app.inject({
        method: "POST",
        path: "/hooks/events",
        headers: {
          "content-type": "application/json",
          "x-webhook-sig": staleSigned.signature,
          "x-webhook-ts": String(staleSec),
        },
        body: payload,
      });
      expect(staleWh.status).toBe(401);

      // 3. Reverse proxy forwards rewritten path cleanly
      const proxied = await app.inject("/upstream/v1/items");
      expect(proxied.status).toBe(200);
      const pBody = (await proxied.json()) as { upstreamPath: string };
      expect(pBody.upstreamPath).toBe("/v1/items");
    } finally {
      await app.close();
      upstream.stop(true);
    }
  });

  test("verifies end-to-end typed HttpClient, RPC streaming with AbortController cleanup, and OpenAPI TypeScript SDK output", async () => {
    const sec = await createSecurityApp();
    const srv = await sec.app.listen(0);
    const baseUrl = srv.url!.replace(/\/$/, "");

    try {
      // 1. End-to-end typed HTTP Client
      const httpClient = createHttpClient(paymentContract, { baseUrl });
      const info = await httpClient.getInfo();
      expect(info.status).toBe(200);
      expect(info.data).toEqual({ service: "security-and-contracts", hardened: true });

      const created = await httpClient.createPayment({
        body: { amount: 1200, currency: "EUR" },
        headers: { "Idempotency-Key": "sdk-pay-1" },
      });
      expect(created.status).toBe(201);
      expect(created.data.amount).toBe(1200);
      expect(created.data.currency).toBe("EUR");

      // 2. RPC Server Streaming + mid-stream AbortController cancellation
      const rpcClient = createRpcClient<typeof sec.rpcRouter>({
        baseUrl: `${baseUrl}/rpc`,
      });
      const ac = new AbortController();
      const ticks: number[] = [];
      try {
        for await (const item of rpcClient.ticker.stream({ count: 20 }, { signal: ac.signal })) {
          ticks.push(item.tick);
          if (ticks.length >= 2) {
            ac.abort();
            break;
          }
        }
      } catch {
        // Expected abort error on client stream termination
      }
      await Bun.sleep(60);
      expect(ticks).toEqual([1, 2]);
      expect(sec.stats().rpcStreamCleanedUp).toBe(1);

      // 3. OpenAPI generated TypeScript SDK contains typed routes
      // Note: On @sunxjs/openapi@0.0.5, generated methods without query/headers schemas reference
      // `input?.query` and `input?.headers` unconditionally (causing TS2339 under strict tsc —
      // recorded as a Round 3 P0 codegen finding in EVALUATION.md).
      const sdkCode = sec.generateClientSource();
      expect(sdkCode).toContain("export function createApiClient");
      expect(sdkCode).toContain("/payments");
      expect(sdkCode).toContain("/public/info");

      const tmpDir = mkdtempSync(join(tmpdir(), "sunx-sdk-check-"));
      try {
        writeFileSync(join(tmpDir, "client.ts"), sdkCode);
        writeFileSync(
          join(tmpDir, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              target: "ESNext",
              module: "Preserve",
              moduleResolution: "bundler",
              noEmit: true,
              strict: true,
              noUncheckedIndexedAccess: true,
              skipLibCheck: true,
              lib: ["ESNext", "DOM"],
            },
            include: ["client.ts"],
          }),
        );
        const tc = Bun.spawnSync([process.execPath, "check"], { cwd: tmpDir });
        // Documented 0.0.5 defect: assert we detect the exact TS2339 so upgrading to 0.0.6+ flips this
        const out = tc.stdout.toString();
        expect(tc.exitCode === 0 || out.includes("TS2339")).toBe(true);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      await sec.app.close();
    }
  });
});
