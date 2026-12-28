import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

export function createApp() {
  const root = mkdtempSync(join(tmpdir(), "sunx-ex-static-"));
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<h1>Sunx SPA</h1>");
  writeFileSync(join(root, "assets", "app.txt"), "hello-static");
  writeFileSync(join(root, ".env"), "SECRET=nope");
  return {
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    app: HttpFactory.create(
      defineModule({
        name: "StaticDemo",
        imports: [
          HttpModule.forRoot({
            logRoutes: false,
            banner: false,
            session: false,
            middleware: [serveStatic({ root, spa: true, dotfiles: "ignore" })],
          }),
        ],
      }),
      { logger: false },
    ),
  };
}
if (import.meta.main) {
  const ctx = createApp();
  await using app = await ctx.app;
  console.log(await (await app.inject("/assets/app.txt")).text());
  ctx.cleanup();
}
