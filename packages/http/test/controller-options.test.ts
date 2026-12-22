import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  createMetadataKey,
  defineController,
  Delete,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Patch,
  Post,
  Put,
  SetMetadata,
  Middleware,
  type HttpContext,
  type HttpNext,
} from "../index.ts";
import { localMetadata } from "./support.ts";

test("@Controller supports options object with prefix/path, middleware, and handler/path excludes rules", async () => {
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
    excludes: ["legacyRemove", "removeById", "patchById", "/internal/stats", "/debug/info/"],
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

  const feature = defineModule({ name: "Items", providers: [ItemsController] });
  const root = defineModule({ name: "Root", imports: [feature, HttpModule.forRoot()] });
  await using app = await HttpFactory.create(root);
  await app.server.bootstrap();
  expect(app.server.routes.map((r) => `${r.method} ${r.path}`)).toEqual([
    "GET /items",
    "GET /items/:id",
  ]);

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

test("@Controller supports (prefix, options), path alias, and base controller inheritance with excludes and includes", async () => {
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
  @Middleware(baseMw)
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

  @Controller("/readonly-users", { excludes: ["update", "remove"], middleware: [subMw] })
  @SetMetadata(ROLE, "sub-role")
  class ReadonlyUsersController extends BaseCrudController {
    @Get("/")
    override list(ctx: HttpContext) {
      return { kind: "sub-list", role: ctx.route.metadata.get(ROLE) };
    }
  }

  @Controller("/whitelist-users", { includes: ["list", "find"] })
  class WhitelistUsersController extends BaseCrudController {}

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
  localMetadata(WhitelistUsersController);
  localMetadata(PathAliasController);

  const feature = defineModule({
    name: "Crud",
    providers: [ReadonlyUsersController, WhitelistUsersController, PathAliasController],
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

  expect((await app.inject("/whitelist-users")).status).toBe(200);
  expect((await app.inject("/whitelist-users/7")).status).toBe(200);
  expect((await app.inject({ method: "PUT", url: "/whitelist-users/7" })).status).toBe(404);
  expect((await app.inject({ method: "DELETE", url: "/whitelist-users/7" })).status).toBe(404);

  expect((await app.inject("/path-alias/open")).status).toBe(200);
  expect((await app.inject("/path-alias/hidden")).status).toBe(404);
});

test("includes and excludes follow empty no-op and tsconfig-style include -> exclude pipeline", async () => {
  // 1. Both empty arrays -> no-op, all declared routes remain active
  @Controller("/empty-filters", { includes: [], excludes: [] })
  class EmptyFiltersController {
    @Get("/a")
    a() {
      return "a";
    }

    @Post("/b")
    b() {
      return "b";
    }
  }
  localMetadata(EmptyFiltersController);

  // 2. Both non-empty -> includes selects candidates first, then excludes removes matching routes
  @Controller("/pipeline", {
    includes: ["/records/", "health", "conflict"],
    excludes: ["clearRecords", "conflict"],
  })
  class PipelineController {
    @Get("/records")
    listRecords() {
      return ["r1"];
    }

    @Post("/records")
    createRecord() {
      return { created: true };
    }

    @Delete("/records")
    clearRecords() {
      return null;
    }

    @Get("/health")
    health() {
      return "ok";
    }

    @Get("/conflict")
    conflict() {
      return "conflict";
    }

    @Get("/unlisted")
    unlisted() {
      return "unlisted";
    }
  }
  localMetadata(PipelineController);

  // 3. defineController supports includes + excludes pipeline as well
  const FunctionalPipelineController = defineController(
    {
      path: "/fn-pipeline",
      includes: ["/items", "ping"],
      excludes: ["dropItems"],
    },
    (r) => {
      r.get("/items", { name: "getItems" }, () => ["i1"]);
      r.delete("/items", { name: "dropItems" }, () => null);
      r.get("/ping", { name: "ping" }, () => "pong");
      r.get("/secret", { name: "secret" }, () => "secret");
    },
  );

  // 4. Filtering out every route via includes or excludes is allowed without startup error
  @Controller("/disabled", { includes: ["nonExistentHandler"] })
  class DisabledController {
    @Get("/ping")
    ping() {
      return "pong";
    }
  }
  localMetadata(DisabledController);

  const feature = defineModule({
    name: "Filters",
    providers: [
      EmptyFiltersController,
      PipelineController,
      FunctionalPipelineController,
      DisabledController,
    ],
  });
  const root = defineModule({ name: "Root", imports: [feature, HttpModule.forRoot()] });
  await using app = await HttpFactory.create(root);

  expect((await app.inject("/empty-filters/a")).status).toBe(200);
  expect((await app.inject({ method: "POST", url: "/empty-filters/b" })).status).toBe(201);

  expect((await app.inject("/pipeline/records")).status).toBe(200);
  expect((await app.inject({ method: "POST", url: "/pipeline/records" })).status).toBe(201);
  expect((await app.inject({ method: "DELETE", url: "/pipeline/records" })).status).toBe(404);
  expect((await app.inject("/pipeline/health")).status).toBe(200);
  expect((await app.inject("/pipeline/conflict")).status).toBe(404);
  expect((await app.inject("/pipeline/unlisted")).status).toBe(404);

  expect((await app.inject("/fn-pipeline/items")).status).toBe(200);
  expect((await app.inject({ method: "DELETE", url: "/fn-pipeline/items" })).status).toBe(404);
  expect((await app.inject("/fn-pipeline/ping")).status).toBe(200);
  expect((await app.inject("/fn-pipeline/secret")).status).toBe(404);

  expect((await app.inject("/disabled/ping")).status).toBe(404);
});

test("@Controller validates invalid options and rejects malformed includes/excludes rules eagerly", () => {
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
  expect(() => Controller("/a", { includes: "list" as never })).toThrow(HttpDefinitionError);
  expect(() => Controller("/a", { middleware: "bad" as never })).toThrow(HttpDefinitionError);

  for (const key of ["includes", "excludes"] as const) {
    expect(() => Controller("/a", { [key]: [""] })).toThrow(HttpDefinitionError);
    expect(() => Controller("/a", { [key]: ["   "] })).toThrow(HttpDefinitionError);
    expect(() => Controller("/a", { [key]: ["DELETE /:id"] })).toThrow(HttpDefinitionError);
    expect(() => Controller("/a", { [key]: ["DEL /:id"] })).toThrow(HttpDefinitionError);
    expect(() => Controller("/a", { [key]: ["debug/info"] })).toThrow(HttpDefinitionError);
    expect(() => Controller("/a", { [key]: [{ path: "/debug" } as never] })).toThrow(
      HttpDefinitionError,
    );
    expect(() =>
      Controller("/a", { [key]: [{ method: "DELETE", path: "/:id" } as never] }),
    ).toThrow(HttpDefinitionError);
    expect(() => Controller("/a", { [key]: [123 as never] })).toThrow(HttpDefinitionError);
  }
});
