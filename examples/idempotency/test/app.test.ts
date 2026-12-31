import { expect, test } from "bun:test";
import { createIdempotencyApp, PaymentsController } from "../src/index.ts";

test("idempotency replays identical requests and rejects payload mismatch", async () => {
  await using app = await createIdempotencyApp();
  await app.bootstrap();
  const ctrl = app.get(PaymentsController);

  const r1 = await app.inject({
    method: "POST",
    path: "/payments/charge",
    headers: { "idempotency-key": "pay-1" },
    json: { amount: 100 },
  });
  const r2 = await app.inject({
    method: "POST",
    path: "/payments/charge",
    headers: { "idempotency-key": "pay-1" },
    json: { amount: 100 },
  });
  expect(r1.status).toBe(201);
  expect(await r1.json()).toEqual({ chargeId: "chg-1", amount: 100 });
  expect(await r2.json()).toEqual({ chargeId: "chg-1", amount: 100 });
  expect(ctrl.charges).toBe(1);

  const mismatch = await app.inject({
    method: "POST",
    path: "/payments/charge",
    headers: { "idempotency-key": "pay-1" },
    json: { amount: 999 },
  });
  expect(mismatch.status).toBe(422);
});
