import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpError,
  HttpStatus,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

const STARTED_AT = Symbol("example:started-at");

/** 全局中间件：记录耗时并写入响应头。 */
class TimingMiddleware implements HttpMiddleware {
  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    ctx.state.set(STARTED_AT, performance.now());
    const response = await next();
    const headers = new Headers(response.headers);
    headers.set(
      "x-duration-ms",
      (performance.now() - (ctx.state.get(STARTED_AT) as number)).toFixed(2),
    );
    return new Response(response.body, { status: response.status, headers });
  }
}

/** Controller 级中间件：只保护 SecureController。 */
class TokenMiddleware implements HttpMiddleware {
  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    if (ctx.headers.get("x-token") !== "secret") {
      throw new HttpError(HttpStatus.UNAUTHORIZED, "Missing x-token");
    }
    return await next();
  }
}

@Controller("/secure")
class SecureController {
  @Get("/")
  index(ctx: HttpContext) {
    return {
      ok: true,
      timingRecorded: ctx.state.has(STARTED_AT),
    };
  }
}

const feature = defineModule({
  name: "Middleware",
  providers: [TimingMiddleware, TokenMiddleware, SecureController],
});

await serveExample({
  name: "Middleware",
  feature,
  middleware: [TimingMiddleware],
  controllers: [
    {
      controller: SecureController,
      middleware: [TokenMiddleware],
    },
  ],
});
