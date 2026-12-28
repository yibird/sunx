import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { compress } from "@sunxjs/http-compress";

export function createApp() {
  const Ctrl = defineController({ name: "DataCtrl", path: "/" }, (r) => {
    r.get("/large", () => "hello world ".repeat(200));
  });
  return HttpFactory.create(
    defineModule({
      name: "CompressDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [compress({ threshold: 100, encodings: ["gzip", "deflate"] })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  const res = await app.inject({ path: "/large", headers: { "accept-encoding": "gzip" } });
  console.log("content-encoding:", res.headers.get("content-encoding"));
}
