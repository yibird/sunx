import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { basicAuth, getBasicAuthUser } from "@sunxjs/http-basic-auth";

export function createApp() {
  const Ctrl = defineController({ name: "AdminCtrl", path: "/" }, (r) => {
    r.get("/admin", (ctx) => ({ user: getBasicAuthUser(ctx) ?? null }));
  });
  return HttpFactory.create(
    defineModule({
      name: "BasicAuthDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [basicAuth({ users: { admin: "s3cr3t" }, realm: "Admin" })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  await using app = await createApp();
  const srv = await app.listen(3010);
  console.log("BasicAuth demo:", srv.url);
}
