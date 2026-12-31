import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { csrf } from "@sunxjs/http-csrf";

export function createApp() {
  const Ctrl = defineController({ name: "FormCtrl", path: "/" }, (r) => {
    r.post("/submit", () => ({ ok: true }));
  });
  return HttpFactory.create(
    defineModule({
      name: "CsrfDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [csrf({ trustedOrigins: ["https://app.sunx.dev"] })],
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
    (
      await app.inject({
        method: "POST",
        path: "/submit",
        headers: { origin: "https://evil.test" },
      })
    ).status,
  );
}
