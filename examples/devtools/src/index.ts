import { defineModule } from "@sunxjs/core";
import { DevToolsModule } from "@sunxjs/devtools";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";

export function createDevToolsApp() {
  const ApiCtrl = defineController({ name: "DemoApiCtrl", path: "/api" }, (r) => {
    r.get("/hello", () => ({ msg: "hello devtools" }));
  });
  return HttpFactory.create(
    defineModule({
      name: "DevToolsDemo",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        DevToolsModule.forRoot({ path: "/__sunx", allowInProduction: false }),
      ],
      providers: [ApiCtrl],
    }),
    { logger: false },
  );
}

if (import.meta.main) {
  await using app = await createDevToolsApp();
  const srv = await app.listen(3004);
  console.log(`DevTools UI: ${srv.url}__sunx`);
}
