import { afterEach, expect, test } from "bun:test";
import {
  createApp,
  createLogger,
  defineModule,
  Injectable,
  Module,
  type Application,
} from "@sunx/core";
import { Controller, Get, HttpModule, HttpServer, type HttpContext } from "@sunx/http";
import { OpenApiModule, type OpenApiDocument } from "../index.ts";

const apps: Application[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

@Injectable()
@Controller("/items")
class ItemsModuleController {
  @Get("/:id")
  find(ctx: HttpContext<{ id: string }>) {
    return { id: ctx.params.id };
  }
}

test("OpenAPI documents listed modules while HTTP discovers the docs controller automatically", async () => {
  const feature = defineModule({
    name: "Items",
    providers: [ItemsModuleController],
  });
  const openApi = OpenApiModule.forRoot({
    title: "Items API",
    version: "1.0.0",
    modules: [feature],
  });
  const http = HttpModule.forRoot({
    server: { port: 0 },
  });
  const app = createApp(
    {
      name: "Root",
      imports: [feature, http, openApi.module],
    },
    { logger: createLogger({ level: "silent" }) },
  );
  apps.push(app);

  await app.init();
  await app.start();
  const server = app.get(HttpServer);

  const document = (await (
    await fetch(new URL("/openapi.json", server.url))
  ).json()) as OpenApiDocument;
  expect(Object.keys(document.paths)).toEqual(["/items/{id}"]);
  expect(JSON.stringify(document)).not.toContain("/openapi.json");
  expect(await (await fetch(new URL("/items/7", server.url))).json()).toEqual({ id: "7" });
});

test("OpenAPI modules accept @Module classes", async () => {
  @Module({ providers: [ItemsModuleController] })
  class DecoratedItemsModule {}

  const openApi = OpenApiModule.forRoot({
    title: "Items API",
    version: "1.0.0",
    modules: [DecoratedItemsModule],
  });
  const http = HttpModule.forRoot({ server: { port: 0 } });
  const app = createApp(
    {
      name: "Root",
      imports: [DecoratedItemsModule, http, openApi.module],
    },
    { logger: createLogger({ level: "silent" }) },
  );
  apps.push(app);

  await app.init();
  await app.start();
  const server = app.get(HttpServer);
  const document = (await (
    await fetch(new URL("/openapi.json", server.url))
  ).json()) as OpenApiDocument;
  expect(Object.keys(document.paths)).toEqual(["/items/{id}"]);
});
