import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { Controller, Get, HttpError, type HttpContext } from "../index.ts";
import { closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

class FailingDispose {
  dispose(): void {
    throw new Error("scope dispose failed");
  }
}
localMetadata(FailingDispose);

@Controller("/scope-cleanup")
class ScopeCleanupController {
  @Get("/sync")
  sync(ctx: HttpContext) {
    void ctx.scope; // 创建请求作用域，但不产生异步操作
    return { ok: true };
  }

  @Get("/async")
  async async(ctx: HttpContext) {
    await ctx.scope.resolve(FailingDispose);
    return { ok: true };
  }

  @Get("/async-error")
  async failure(): Promise<never> {
    throw new HttpError(418, "async failure");
  }
}
localMetadata(ScopeCleanupController);

test("request scopes are disposed on sync and async paths without breaking responses", async () => {
  const feature = defineModule({
    name: "ScopeCleanup",
    providers: [
      { provide: FailingDispose, useClass: FailingDispose, scope: "scoped", inject: [] },
      ScopeCleanupController,
    ],
  });
  const { server } = await startHttp({
    feature,
    controllers: [ScopeCleanupController],
  });

  const sync = await fetch(new URL("/scope-cleanup/sync", server.url));
  expect(sync.status).toBe(200);
  expect(await sync.json()).toEqual({ ok: true });

  const async = await fetch(new URL("/scope-cleanup/async", server.url));
  expect(async.status).toBe(200);
  expect(await async.json()).toEqual({ ok: true });

  const failure = await fetch(new URL("/scope-cleanup/async-error", server.url));
  expect(failure.status).toBe(418);
  expect(await failure.json()).toEqual({
    statusCode: 418,
    message: "async failure",
  });
});
