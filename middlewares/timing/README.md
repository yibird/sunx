# @sunxjs/http-timing

Zero-dependency sub-microsecond `Bun.nanoseconds()` `Server-Timing` middleware for `@sunxjs/http`, natively rendered in Chrome, Safari, and Firefox DevTools while preserving Sunx's zero-Promise synchronous fast path.

## Installation

```bash
bun add @sunxjs/http-timing
```

## Usage

```ts
import { Controller, Get, HttpModule, type HttpContext } from "@sunxjs/http";
import { endTime, setMetric, startTime, timing, wrapTime } from "@sunxjs/http-timing";

@Controller("/orders")
class OrdersController {
  @Get("/")
  list(ctx: HttpContext) {
    setMetric(ctx, "cache", "HIT");
    startTime(ctx, "parse", "Query Normalize");
    endTime(ctx, "parse");
    return wrapTime(ctx, "serialize", () => [{ id: 1 }], "DTO Map");
  }
}

HttpModule.forRoot({
  controllers: [OrdersController],
  middleware: [timing({ crossOrigin: true })],
});
```
