import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";

export function createApp() {
  const Ctrl = defineController({ name: "UploadCtrl", path: "/" }, (r) => {
    r.post("/upload", async (ctx) => ({ bytes: (await ctx.req.text()).length }));
  });
  return HttpFactory.create(
    defineModule({
      name: "BodyLimitDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [bodyLimit({ maxBytes: 16 })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log((await app.inject({ method: "POST", path: "/upload", body: "ok" })).status);
}
