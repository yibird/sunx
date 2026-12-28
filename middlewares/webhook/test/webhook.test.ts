import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  defineRouteSchemas,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type RouteContext,
} from "@sunxjs/http";
import { getWebhook, signWebhookPayload, webhook } from "../index.ts";

describe("@sunxjs/http-webhook", () => {
  test("verifies exact raw body bytes with multi-secret rotation, replay window, ctx.webhook, and downstream body schema validation", async () => {
    const FIXED_NOW_MS = 1_780_000_000_000;
    const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

    const eventSchema = createSchemaAdapter<{ event: string; amount: number }>((val) => {
      if (
        val &&
        typeof val === "object" &&
        typeof (val as { event?: unknown }).event === "string" &&
        typeof (val as { amount?: unknown }).amount === "number"
      ) {
        return { value: val as { event: string; amount: number } };
      }
      return { issues: [{ message: "invalid webhook event" }] };
    });

    const hookRoute = defineRouteSchemas({
      path: "/events",
      body: eventSchema,
    });

    @Controller("/hooks")
    class HooksController {
      @Post(hookRoute)
      receive(input: RouteContext<typeof hookRoute>) {
        const wh = input.webhook!;
        return {
          event: input.body.event,
          amount: input.body.amount,
          id: wh.id,
          timestamp: wh.timestamp,
          secretIdx: wh.matchedSecretIndex,
          rawTextMatch: wh.text() === new TextDecoder().decode(wh.rawBody),
          helperSame: getWebhook(input) === wh,
        };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [HooksController],
          middleware: [
            webhook({
              secret: ["sec_current_2026", "sec_previous_2025"],
              toleranceSec: 300,
              maxBytes: 1024,
              now: () => FIXED_NOW_MS,
            }),
          ],
        }),
      ],
      providers: [HooksController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    // Exact whitespace-sensitive raw JSON payload (re-serializing would change whitespace & break MAC!)
    const rawJson = '{\n  "event": "invoice.paid",\n  "amount": 9900\n}';

    // 1. Signed with rotated OLD secret (index 1) -> verified!
    const signedOld = signWebhookPayload({
      secret: "sec_previous_2025",
      payload: rawJson,
      timestamp: FIXED_NOW_SEC - 120,
      id: "evt_001",
    });
    const okRes = await app.inject({
      method: "POST",
      path: "/hooks/events",
      headers: {
        "content-type": "application/json",
        ...signedOld.headers,
      },
      body: rawJson,
    });
    expect(okRes.status).toBe(201);
    expect(await okRes.json()).toEqual({
      event: "invoice.paid",
      amount: 9900,
      id: "evt_001",
      timestamp: FIXED_NOW_SEC - 120,
      secretIdx: 1,
      rawTextMatch: true,
      helperSame: true,
    });

    // 2. Single whitespace mutation on raw body -> 401 signature mismatch
    const tamperedBody = await app.inject({
      method: "POST",
      path: "/hooks/events",
      headers: {
        "content-type": "application/json",
        ...signedOld.headers,
      },
      body: '{"event":"invoice.paid","amount":9900}',
    });
    expect(tamperedBody.status).toBe(401);

    // 3. Replay attack (timestamp older than toleranceSec 300s) -> 401
    const stale = signWebhookPayload({
      secret: "sec_current_2026",
      payload: rawJson,
      timestamp: FIXED_NOW_SEC - 301,
    });
    const replayRes = await app.inject({
      method: "POST",
      path: "/hooks/events",
      headers: { "content-type": "application/json", ...stale.headers },
      body: rawJson,
    });
    expect(replayRes.status).toBe(401);

    // 4. Future clock-skew attack (> +300s) -> 401
    const future = signWebhookPayload({
      secret: "sec_current_2026",
      payload: rawJson,
      timestamp: FIXED_NOW_SEC + 305,
    });
    const futureRes = await app.inject({
      method: "POST",
      path: "/hooks/events",
      headers: { "content-type": "application/json", ...future.headers },
      body: rawJson,
    });
    expect(futureRes.status).toBe(401);

    // 5. Payload exceeding maxBytes -> 413
    const hugeBody = JSON.stringify({ event: "x".repeat(2000), amount: 1 });
    const hugeSigned = signWebhookPayload({
      secret: "sec_current_2026",
      payload: hugeBody,
      timestamp: FIXED_NOW_SEC,
    });
    const hugeRes = await app.inject({
      method: "POST",
      path: "/hooks/events",
      headers: { "content-type": "application/json", ...hugeSigned.headers },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);

    await app.close();
  });

  test("supports Standard Webhooks (whsec_), Stripe, and GitHub presets", async () => {
    const FIXED_NOW_MS = 1_780_000_000_000;
    const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);
    const stdSecret = `whsec_${Buffer.from("standard-webhooks-32-byte-secret!").toString("base64")}`;

    @Controller("/presets")
    class PresetController {
      @Post("/standard")
      standard(ctx: HttpContext) {
        return { id: ctx.webhook?.id, data: ctx.webhook?.json() };
      }

      @Post("/stripe")
      stripe(ctx: HttpContext) {
        return { ts: ctx.webhook?.timestamp, data: ctx.webhook?.json() };
      }

      @Post("/github")
      github(ctx: HttpContext) {
        return { id: ctx.webhook?.id, data: ctx.webhook?.json() };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [PresetController],
          middleware: [
            {
              ...webhook({
                preset: "standard",
                secret: stdSecret,
                now: () => FIXED_NOW_MS,
              }),
              matchPaths: ["/presets/standard"],
            },
            {
              ...webhook({
                preset: "stripe",
                secret: "whsec_stripe_raw",
                now: () => FIXED_NOW_MS,
              }),
              matchPaths: ["/presets/stripe"],
            },
            {
              ...webhook({
                preset: "github",
                secret: "gh_secret_key",
              }),
              matchPaths: ["/presets/github"],
            },
          ],
        }),
      ],
      providers: [PresetController],
    })
    class PresetModule {}

    const app = await HttpFactory.create(PresetModule);
    const payload = '{"ok":true}';

    const stdSigned = signWebhookPayload({
      preset: "standard",
      secret: stdSecret,
      payload,
      timestamp: FIXED_NOW_SEC,
      id: "msg_std_1",
    });
    const r1 = await app.inject({
      method: "POST",
      path: "/presets/standard",
      headers: stdSigned.headers,
      body: payload,
    });
    expect(r1.status).toBe(201);
    expect(await r1.json()).toEqual({ id: "msg_std_1", data: { ok: true } });

    const stripeSigned = signWebhookPayload({
      preset: "stripe",
      secret: "whsec_stripe_raw",
      payload,
      timestamp: FIXED_NOW_SEC,
    });
    const r2 = await app.inject({
      method: "POST",
      path: "/presets/stripe",
      headers: stripeSigned.headers,
      body: payload,
    });
    expect(r2.status).toBe(201);
    expect(await r2.json()).toEqual({ ts: FIXED_NOW_SEC, data: { ok: true } });

    const ghSigned = signWebhookPayload({
      preset: "github",
      secret: "gh_secret_key",
      payload,
      id: "gh_deliv_99",
    });
    const r3 = await app.inject({
      method: "POST",
      path: "/presets/github",
      headers: ghSigned.headers,
      body: payload,
    });
    expect(r3.status).toBe(201);
    expect(await r3.json()).toEqual({ id: "gh_deliv_99", data: { ok: true } });

    await app.close();
  });

  test("validates configuration eagerly", () => {
    expect(() => webhook({ secret: "" })).toThrow(HttpDefinitionError);
    expect(() => webhook({ secret: [] })).toThrow(HttpDefinitionError);
    expect(() => webhook({ secret: "k", preset: "bad" as never })).toThrow(HttpDefinitionError);
    expect(() => webhook({ secret: "k", toleranceSec: -1 })).toThrow(HttpDefinitionError);
    expect(() => webhook({ secret: "k", unknown: 1 } as never)).toThrow(HttpDefinitionError);
    expect(() => signWebhookPayload({ secret: "k", body: '{"a":1}' } as never)).toThrow(
      /did you mean "payload"/,
    );
  });
});
