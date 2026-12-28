import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { helmet } from "@sunxjs/http-helmet";

export function createApp() {
  const Ctrl = defineController({ name: "SecCtrl", path: "/" }, (r) => {
    r.get("/hello", () => "safe");
  });
  return HttpFactory.create(
    defineModule({
      name: "HelmetDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [helmet()],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log([...(await app.inject("/hello")).headers.entries()]);
}
