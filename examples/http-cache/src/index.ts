import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { httpCache, MemoryResponseCacheStore } from "@sunxjs/http-cache";

export function createApp() {
  let hits = 0;
  const Ctrl = defineController({ name: "FeedCtrl", path: "/" }, (r) => {
    r.get("/feed", () => ({ hit: ++hits }));
  });
  return {
    getHits: () => hits,
    app: HttpFactory.create(
      defineModule({
        name: "HttpCacheDemo",
        imports: [
          HttpModule.forRoot({
            logRoutes: false,
            banner: false,
            session: false,
            middleware: [httpCache({ ttl: 10_000, store: new MemoryResponseCacheStore() })],
          }),
        ],
        providers: [Ctrl],
      }),
      { logger: false },
    ),
  };
}
if (import.meta.main) {
  const ctx = createApp();
  await using app = await ctx.app;
  console.log(await (await app.inject("/feed")).json(), await (await app.inject("/feed")).json());
}
