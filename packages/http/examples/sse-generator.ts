import { defineModule } from "@sunxjs/core";
import { Controller, Sse, type SseEvent } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@Controller("/events")
class GeneratedEventsController {
  @Sse("/numbers")
  async *numbers(): AsyncIterable<SseEvent> {
    for (let value = 0; value < 5; value++) {
      yield {
        id: String(value),
        event: "number",
        data: { value },
      };
      await Bun.sleep(300);
    }
  }
}

const feature = defineModule({
  name: "SseGenerator",
  providers: [GeneratedEventsController],
});

await serveExample({
  name: "SSE Generator",
  feature,
  controllers: [GeneratedEventsController],
});
