import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import * as fc from "fast-check";
import { Controller, Get, HttpServer, type HttpContext } from "../../index.ts";
import { createHttpApp, localMetadata } from "../support.ts";

const NUM_RUNS = 12;

@Controller("/timeout-property")
class DelayController {
  @Get("/delay")
  async delay(ctx: HttpContext) {
    await new Promise<void>((resolve) => setTimeout(resolve, Number(ctx.query.get("ms") ?? "0")));
    return { finished: true };
  }
}

localMetadata(DelayController);

test("a request slower than its timeout always returns 504 and a faster one always succeeds", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 25 }),
      fc.integer({ min: 40, max: 90 }),
      async (timeout, slowDelay) => {
        const feature = defineModule({ name: "TimeoutProperty", providers: [DelayController] });
        const { app } = createHttpApp({
          feature,
          controllers: [DelayController],
          options: { timeout },
        });
        await app.init();
        await app.start();
        const server = app.get(HttpServer);
        try {
          const fast = await server.fetch({
            method: "GET",
            url: "/timeout-property/delay?ms=0",
          });
          const slow = await server.fetch({
            method: "GET",
            url: `/timeout-property/delay?ms=${slowDelay}`,
          });
          expect(fast.status).toBe(200);
          expect(slow.status).toBe(504);
          expect(await slow.json()).toEqual({ statusCode: 504, message: "Request timed out" });
        } finally {
          await app.stop();
          await app.close();
        }
      },
    ),
    { numRuns: NUM_RUNS },
  );
});
