import { expect, test } from "bun:test";
import { createFullstackSaasApp } from "../src/index.ts";

test("fullstack-saas exercises 18+ Sunx modules end-to-end in one real backend app", async () => {
  const ctx = await createFullstackSaasApp();
  const { app, emailTransport, logMemory, StorageManager, OrderDomainService, Scheduler } = ctx;
  try {
    await app.bootstrap();
    await app.start();

    // 1. Health checks (/livez and /readyz with drizzleCheck) + security headers
    const ready = await app.inject({
      path: "/readyz",
      headers: { origin: "https://console.acme.test" },
    });
    expect(ready.status).toBe(200);
    expect(ready.headers.get("access-control-allow-origin")).toBe("https://console.acme.test");
    expect(ready.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ready.headers.get("server-timing")).toBeTruthy();

    // 2. Unauthenticated request blocked with 401
    expect((await app.inject("/api/orders")).status).toBe(401);

    // 3. Login with W3C traceparent -> password redacted in structured logs
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const loginRes = await app.inject({
      method: "POST",
      path: "/api/auth/login",
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      json: { userId: "u-member", password: "member-pass-123" },
    });
    expect(loginRes.status).toBe(201);
    const { token: memberToken } = (await loginRes.json()) as { token: string };
    const loginLog = logMemory.records.find((r) => r.entry.message === "auth login attempt");
    expect(loginLog?.entry.traceId).toBe(traceId);
    expect(loginLog?.formatted).not.toContain("member-pass-123");

    // 4. Create order with TypeBox validation + response stripping + @Idempotent replay
    const create1 = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${memberToken}`,
        "idempotency-key": "idem-order-1",
      },
      json: { sku: "PRO-TEAM", amountCents: 2000 },
    });
    expect(create1.status).toBe(201);
    const order1 = (await create1.json()) as Record<string, unknown>;
    expect(order1).toMatchObject({
      tenantId: "acme",
      userId: "u-member",
      sku: "PRO-TEAM",
      amountCents: 1800, // 10% PRO discount applied
      status: "paid",
    });
    expect("internalDebug" in order1).toBe(false);

    // Replay same Idempotency-Key returns identical orderId without charging wallet twice
    const create1Replay = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${memberToken}`,
        "idempotency-key": "idem-order-1",
      },
      json: { sku: "PRO-TEAM", amountCents: 2000 },
    });
    expect(create1Replay.status).toBe(201);
    expect(((await create1Replay.json()) as { id: string }).id).toBe(order1.id as string);

    // Same Idempotency-Key with mismatched payload rejected (422)
    const mismatch = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${memberToken}`,
        "idempotency-key": "idem-order-1",
      },
      json: { sku: "DIFFERENT", amountCents: 2000 },
    });
    expect(mismatch.status).toBe(422);

    // 5. @Transactional() rollback on failure leaves wallet balance untouched (5000 - 1800 = 3200)
    const failedTx = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${memberToken}`,
        "idempotency-key": "idem-order-rollback",
      },
      json: { sku: "FLAKY_DEGRADED", amountCents: 1000, simulateFailure: true },
    });
    expect(failedTx.status).toBe(400);
    expect(await app.get(OrderDomainService).getBalance("u-member")).toBe(3200);
    // Resilience fallback + retry ran cleanly on FLAKY_DEGRADED
    expect(ctx.getPricingHits()).toBeGreaterThanOrEqual(3);

    // 6. Wait for background Queue -> Storage + Email fulfillment
    for (let i = 0; i < 40 && emailTransport.outbox.length < 1; i++) {
      await Bun.sleep(10);
    }
    expect(emailTransport.outbox.length).toBe(1);
    expect(emailTransport.outbox[0]?.message.html).toContain(String(order1.id));
    const receiptText = await app
      .get(StorageManager)
      .disk("receipts")
      .getText(`receipts/${order1.id}.json`);
    expect(receiptText).toContain("PRO-TEAM");

    // 7. Cached list + ETag 304 + ALS session match
    const list1 = await app.inject({
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${memberToken}`,
        traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
      },
    });
    expect(list1.status).toBe(200);
    const listEtag = list1.headers.get("etag");
    expect(listEtag).toBeTruthy();
    const listBody = (await list1.json()) as {
      tenantId: string;
      alsMatch: boolean;
      traceId: string;
      items: { id: string }[];
    };
    expect(listBody.alsMatch).toBe(true);
    expect(listBody.traceId).toBe(traceId);
    expect(listBody.items.length).toBe(1);

    const list304 = await app.inject({
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${memberToken}`,
        traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
        "if-none-match": listEtag!,
      },
    });
    expect(list304.status).toBe(304);

    // 8. RBAC enforcement: member lacks orders:reconcile (403), admin with wildcard orders:* succeeds (201)
    expect(
      (
        await app.inject({
          method: "POST",
          path: "/api/orders/reconcile",
          headers: { authorization: `Bearer ${memberToken}` },
        })
      ).status,
    ).toBe(403);

    const adminLogin = (await (
      await app.inject({
        method: "POST",
        path: "/api/auth/login",
        json: { userId: "u-admin", password: "admin-pass-456" },
      })
    ).json()) as { token: string };

    const recRes = await app.inject({
      method: "POST",
      path: "/api/orders/reconcile",
      headers: { authorization: `Bearer ${adminLogin.token}` },
    });
    expect(recRes.status).toBe(201);
    expect(await recRes.json()).toEqual({ reconciledCount: 1 });

    // Cross-user idempotency isolation (0.0.6): admin reusing member's Idempotency-Key creates admin's own order
    const adminOrderRes = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: {
        authorization: `Bearer ${adminLogin.token}`,
        "idempotency-key": "idem-order-1",
      },
      json: { sku: "ADMIN-PLAN", amountCents: 1500 },
    });
    expect(adminOrderRes.status).toBe(201);
    const adminOrder = (await adminOrderRes.json()) as { id: string; userId: string };
    expect(adminOrder.userId).toBe("u-admin");
    expect(adminOrder.id).not.toBe(order1.id);

    // 9. Scheduled reconciliation job trigger
    await app.get(Scheduler).trigger("reconcile-orders");
    expect(ctx.getReconciledCount()).toBe(2);

    // 10. OpenAPI document + TypeScript SDK generation
    const sdk = await ctx.generateSdk();
    expect(sdk).toContain("export");
    expect(sdk).toContain("/api/orders");

    // 11. Prometheus auto-instrumented multi-subsystem metrics check
    const metrics = await (await app.inject("/metrics")).text();
    expect(metrics).toContain("saas_http_server_requests");
    expect(metrics).toContain("saas_cache_");
    expect(metrics).toContain("saas_storage_");
    expect(metrics).toContain("saas_email_");
    expect(metrics).toContain("saas_queue_");
    expect(metrics).toContain("saas_auth_");
    expect(metrics).toContain("saas_idempotency_");
    expect(metrics).toContain("saas_schedule_");
  } finally {
    await app.close();
    ctx.cleanup();
  }
});
