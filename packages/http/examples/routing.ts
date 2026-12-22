import { defineModule } from "@sunxjs/core";
import { Controller, Get, Post, type RouteContext } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@Controller("api/v1/")
class ItemsController {
  @Get("items/")
  list(ctx: RouteContext) {
    return {
      items: [{ id: "1", name: "Ada" }],
      filter: ctx.query.get("filter"), // 未声明 query schema，保持 URLSearchParams
    };
  }

  @Get("items/:id")
  find(ctx: RouteContext<"items/:id">) {
    return { id: ctx.params.id };
  }

  @Post("items/", {
    responseHeaders: { "x-created": "1" }, // 状态默认 201
  })
  create() {
    return { id: "2", name: "Grace" };
  }

  @Get("empty")
  empty() {
    return null; // 204 No Content
  }

  @Get("raw")
  raw() {
    return new Response("raw response", {
      status: 202,
      headers: { "content-type": "text/plain" },
    });
  }

  @Get("redirect")
  redirect(ctx: RouteContext) {
    return ctx.redirect("/api/v1/items");
  }
}

const feature = defineModule({
  name: "Routing",
  providers: [ItemsController],
});

await serveExample({
  name: "Routing",
  feature,
  controllers: [ItemsController],
});
