import { defineModule } from "@sunxjs/core";
import { Controller, Get, type HttpContext } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

/** Scoped Provider：每次 HTTP 请求拥有同一个实例，请求结束后自动释放。 */
class RequestId {
  readonly value = crypto.randomUUID();
}

@Controller("/scope")
class ScopeController {
  @Get("/")
  async index(ctx: HttpContext) {
    const first = await ctx.scope.resolve(RequestId);
    const second = await ctx.scope.resolve(RequestId);
    return {
      id: first.value,
      sameInstance: first === second,
    };
  }
}

const feature = defineModule({
  name: "Scope",
  providers: [
    { provide: RequestId, useClass: RequestId, scope: "scoped", inject: [] },
    ScopeController,
  ],
});

await serveExample({
  name: "Request Scope",
  feature,
  controllers: [ScopeController],
});
