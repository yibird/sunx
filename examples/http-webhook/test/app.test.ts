import { expect, test } from "bun:test";
import { createApp, signWebhookPayload, WEBHOOK_SECRET } from "../src/index.ts";

test("webhook verifies valid Stripe HMAC signature and rejects tampered payload", async () => {
  await using app = await createApp();
  const raw = JSON.stringify({ event: "invoice.paid" });
  const signed = signWebhookPayload({
    secret: WEBHOOK_SECRET,
    preset: "stripe",
    payload: raw,
  });
  const ok = await app.inject(
    new Request("http://sunx.local/hooks/events", {
      method: "POST",
      headers: { "content-type": "application/json", ...signed.headers },
      body: raw,
    }),
  );
  expect(ok.status).toBe(201);
  expect(await ok.json()).toEqual({ verified: true, payload: { event: "invoice.paid" } });

  const tampered = await app.inject(
    new Request("http://sunx.local/hooks/events", {
      method: "POST",
      headers: { "content-type": "application/json", ...signed.headers },
      body: JSON.stringify({ event: "tampered" }),
    }),
  );
  expect(tampered.status).toBe(401);
});
