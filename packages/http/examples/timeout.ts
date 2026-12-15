import { defineModule } from "@sunxjs/core";
import { Controller, Get, type Input } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

@Controller("/timeout")
class TimeoutController {
  @Get("/slow")
  async slow(input: Input) {
    await sleep(500);
    return { completed: true, aborted: input.signal.aborted };
  }

  @Get("/no-timeout", { timeoutMs: 0 })
  async noTimeout(input: Input) {
    await sleep(300);
    return { completed: true, aborted: input.signal.aborted };
  }
}

const feature = defineModule({
  name: "Timeout",
  providers: [TimeoutController],
});

await serveExample({
  name: "Timeout",
  feature,
  http: { timeout: 200 },
  controllers: [TimeoutController],
});
