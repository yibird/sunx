import { expect, test } from "bun:test";
import { defineModule } from "@sunx/core";
import {
  Controller,
  createMetadataKey,
  defineController,
  Delete,
  describeController,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Patch,
  Post,
  Put,
  SetMetadata,
  UseMiddleware,
  type HttpContext,
  type HttpNext,
} from "../index.ts";
import { localMetadata } from "./support.ts";

test("@Controller supports options object with prefix/path, middleware, and all excludes rule forms", async () => {
  const trace: string[] = [];
  const mw = async (ctx: HttpContext, next: HttpNext) => {
    trace.push(`${ctx.method} ${ctx.path}`);
    const res = await next();
    res.headers.set("x-ctrl-mw", "applied");
    return res;
  };

  @Controller({
    prefix: "/items",
    middleware: [mw],
    excludes: [
      "legacyRemove",
      "/internal/stats",
      "DELETE /:id",
      { method: "PATCH", path: "/:id" },
      { path: "debug/info/" },
    ],
  })
  class ItemsController {
    @Get("/")
    list() {
      return ["a", "b"];
    }

    @Get("/:id")
    find() {
      return { id: "1" };
    }

    @Delete("/:id")
    removeById() {
      return null;
    }

    @Patch("/:id")
    patchById() {
      return { patched: true };
    }

    @Post("/legacy-remove")
    legacyRemove() {
      return { legacy: true };
    }

    @Get("/internal/stats")
    internalRead() {
      return "secret";
    }

    @Post("/internal/stats")
    internalWrite() {
      return "secret-write";
    }

    @Get("/debug/info")
    debugInfo() {
      return { debug: true };
    }
  }
  localMetadata(ItemsController);

  // describeController (used by OpenAPI) also reflects excludes
  const described = describeController(ItemsController, { moduleName: "Items" });
  expect(described.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /items", "GET /items/:id"]);

  const feature = defineModule({ name: "Items", providers: [ItemsController] });
  const root = defineModule({ name: "Root", imports: [feature, HttpModule.forRoot()] });
  await using app = await HttpFactory.create(root);

  const listRes = await app.inject("/items");
  expect(listRes.status).toBe(200);
  expect(listRes.headers.get("x-ctrl-mw")).toBe("applied");
  expect(await listRes.json()).toEqual(["a", "b"]);

  const findRes = await app.inject("/items/42");
  expect(findRes.status).toBe(200);

  // Excluded routes all return 404
  expect((await app.inject({ method: "DELETE", url: "/items/42" })).status).toBe(404);
  expect((await app.inject({ method: "PATCH", url: "/items/42" })).status).toBe(404);
  expect((await app.inject({ method: "POST", url: "/items/legacy-remove" })).status).toBe(404);
  expect((await app.inject("/items/internal/stats")).status).toBe(404);
  expect((await app.inject({ method: "POST", url: "/items/internal/stats" })).status).toBe(404);
  expect((await app.inject("/items/debug/info")).status).toBe(404);

  expect(trace).toEqual(["GET /items", "GET /items/:id"]);
});

test("@Controller supports (prefix, options), path alias, and base controller inheritance with excludes", async () => {
  const ROLE = createMetadataKey<string>("sunx.test:role");
  const order: string[] = [];

  const baseMw = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("base");
    return next();
  };
  const subMw = async (_ctx: HttpContext, next: HttpNext) => {
    order.push("sub");
    return next();
  };

  @SetMetadata(ROLE, "base-role")
  @UseMiddleware(baseMw)
  abstract class BaseCrudController {
    @Get("/")
    list(ctx: HttpContext) {
      return { kind: "base-list", role: ctx.route.metadata.get(ROLE) };
    }

    @Get("/:id")
    find() {
      return { kind: "base-find" };
    }

    @Put("/:id")
    update() {
      return { kind: "base-update" };
    }

    @Delete("/:id")
    remove() {
      return null;
    }
  }

  @Controller("/readonly-users", { excludes: ["update", "DELETE /:id"], middleware: [subMw] })
  @SetMetadata(ROLE, "sub-role")
  class ReadonlyUsersController extends BaseCrudController {
    @Get("/")
    override list(ctx: HttpContext) {
      return { kind: "sub-list", role: ctx.route.metadata.get(ROLE) };
    }
  }

  @Controller({ path: "/path-alias", excludes: ["hidden"] })
  class PathAliasController {
    @Get("/open")
    open() {
      return "ok";
    }

    @Get("/hidden")
    hidden() {
      return "no";
    }
  }

  localMetadata(ReadonlyUsersController);
  localMetadata(PathAliasController);

  const feature = defineModule({
    name: "Crud",
    providers: [ReadonlyUsersController, PathAliasController],
  });
  const root = defineModule({ name: "Root", imports: [feature, HttpModule.forRoot()] });
  await using app = await HttpFactory.create(root);

  const listRes = await app.inject("/readonly-users");
  expect(listRes.status).toBe(200);
  expect(await listRes.json()).toEqual({ kind: "sub-list", role: "sub-role" });
  expect(order).toEqual(["base", "sub"]);

  const findRes = await app.inject("/readonly-users/7");
  expect(findRes.status).toBe(200);
  expect(await findRes.json()).toEqual({ kind: "base-find" });

  expect((await app.inject({ method: "PUT", url: "/readonly-users/7" })).status).toBe(404);
  expect((await app.inject({ method: "DELETE", url: "/readonly-users/7" })).status).toBe(404);

  expect((await app.inject("/path-alias/open")).status).toBe(200);
  expect((await app.inject("/path-alias/hidden")).status).toBe(404);
});

test("excluding all declared routes is allowed and defineController also supports excludes", async () => {
  @Controller("/disabled", { excludes: ["ping", "POST /reset"] })
  class DisabledController {
    @Get("/ping")
    ping() {
      return "pong";
    }

    @Post("/reset")
    reset() {
      return { ok: true };
    }
  }
  localMetadata(DisabledController);

  expect(describeController(DisabledController)).toEqual([]);

  @defineController({
    path: "/explicit-ex",
    excludes: ["secret"],
    routes: [
      { method: "GET", path: "/public", handler: "pub" },
      { method: "GET", path: "/secret", handler: "secret" },
    ],
  })
  class ExplicitExController {
    pub() {
      return "public";
    }

    secret() {
      return "secret";
    }
  }
  localMetadata(ExplicitExController);

  const feature = defineModule({
    name: "Disabled",
    providers: [DisabledController, ExplicitExController],
  });
  const root = defineModule({ name: "Root", imports: [feature, HttpModule.forRoot()] });
  await using app = await HttpFactory.create(root);

  expect((await app.inject("/disabled/ping")).status).toBe(404);
  expect((await app.inject({ method: "POST", url: "/disabled/reset" })).status).toBe(404);
  expect((await app.inject("/explicit-ex/public")).status).toBe(200);
  expect((await app.inject("/explicit-ex/secret")).status).toBe(404);
});

test("@Controller validates invalid options and exclude rules eagerly", () => {
  expect(() => Controller({ prefix: "/a", path: "/b" } as never)).toThrow(HttpDefinitionError);
  expect(() => Controller({ prefix: 123 as never })).toThrow(HttpDefinitionError);
  expect(() => Controller(null as never)).toThrow(HttpDefinitionError);
  expect(() => Controller([] as never)).toThrow(HttpDefinitionError);
  expect(() => (Controller as Function)({ prefix: "/a" }, { excludes: [] })).toThrow(
    HttpDefinitionError,
  );
  expect(() => (Controller as Function)("/a", { prefix: "/b" })).toThrow(HttpDefinitionError);
  expect(() => (Controller as Function)("/a", { path: "/b" })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { excludes: "remove" as never })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { middleware: "bad" as never })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { excludes: [""] })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { excludes: ["   "] })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { excludes: ["DEL /:id"] })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { excludes: [{ path: "" }] })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { excludes: [{ method: "BAD" as never, path: "/" }] })).toThrow(
    HttpDefinitionError,
  );
  expect(() => Controller("/a", { excludes: [{ method: 123 as never, path: "/" }] })).toThrow(
    HttpDefinitionError,
  );
  expect(() => Controller("/a", { excludes: [123 as never] })).toThrow(HttpDefinitionError);
});
