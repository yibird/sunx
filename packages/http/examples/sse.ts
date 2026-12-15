import { defineModule } from "@sunxjs/core";
import { Controller, Sse, SseStream, type HttpContext } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@Controller("/events")
class EventsController {
  @Sse("/ticks")
  ticks(ctx: HttpContext): SseStream {
    const stream = new SseStream({ heartbeatMs: 5_000 });
    let tick = 0;
    const timer = setInterval(() => {
      tick++;
      stream.send({
        id: String(tick),
        event: "tick",
        data: { tick, at: Date.now() },
      });
      if (tick >= 5) {
        clearInterval(timer);
        stream.close();
      }
    }, 500);

    stream.onClose(() => clearInterval(timer));
    ctx.signal.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        stream.close();
      },
      { once: true },
    );
    return stream;
  }
}

const feature = defineModule({
  name: "Sse",
  providers: [EventsController],
});

await serveExample({
  name: "SSE",
  feature,
  controllers: [EventsController],
});
