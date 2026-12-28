import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

export function createApp() {
  const Ctrl = defineController({ name: "CorsCtrl", path: "/" }, (r) => {
    r.get("/items", () => [{ id: 1 }]);
  });
  return HttpFactory.create(
    defineModule({
      name: "CorsDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [cors({ origin: "https://app.sunx.dev", credentials: true })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  console.log(
    (await app.inject({ path: "/items", headers: { origin: "https://app.sunx.dev" } })).headers,
  );
}
