import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

export function createApp() {
  const Ctrl = defineController({ name: "ApiCtrl", path: "/" }, (r) => {
    r.get("/ping", () => ({ ok: true }));
  });
  return HttpFactory.create(
    defineModule({
      name: "RateLimitDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [rateLimit({ limit: 2, window: 60_000 })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log((await app.inject("/ping")).status);
}
