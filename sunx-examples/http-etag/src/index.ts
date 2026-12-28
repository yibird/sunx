import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { etag } from "@sunxjs/http-etag";

export function createApp() {
  const Ctrl = defineController({ name: "EtagCtrl", path: "/" }, (r) => {
    r.get("/doc", () => ({ title: "v1" }));
  });
  return HttpFactory.create(
    defineModule({
      name: "EtagDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [etag({ weak: true })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log((await app.inject("/doc")).headers.get("etag"));
}
