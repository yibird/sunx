import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { ipFilter } from "@sunxjs/http-ip-filter";

export function createApp() {
  const Ctrl = defineController({ name: "InternalCtrl", path: "/" }, (r) => {
    r.get("/internal", () => ({ ok: true }));
  });
  return HttpFactory.create(
    defineModule({
      name: "IpFilterDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [ipFilter({ allow: ["10.0.0.0/8", "127.0.0.1"], deny: ["10.0.0.99"] })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log((await app.inject({ path: "/internal", remoteAddress: "10.0.0.2" })).status);
}
