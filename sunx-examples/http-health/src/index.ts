import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { health } from "@sunxjs/http-health";

export function createApp(ready = true) {
  return HttpFactory.create(
    defineModule({
      name: "HealthDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [health({ checks: { db: () => ready } })],
        }),
      ],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp(true);
  console.log(await (await app.inject("/readyz")).json());
}
