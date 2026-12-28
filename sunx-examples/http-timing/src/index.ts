import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { endTime, startTime, timing } from "@sunxjs/http-timing";

export function createApp() {
  const Ctrl = defineController({ name: "TimingCtrl", path: "/" }, (r) => {
    r.get("/work", (ctx) => {
      startTime(ctx, "db", "Database");
      endTime(ctx, "db");
      return { ok: true };
    });
  });
  return HttpFactory.create(
    defineModule({
      name: "TimingDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [timing({ total: true })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log((await app.inject("/work")).headers.get("server-timing"));
}
