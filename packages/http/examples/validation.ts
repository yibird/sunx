import { defineModule } from "@sunxjs/core";
import { Controller, defineRouteSchemas, Get, Post, type RouteContext } from "@sunxjs/http";
import { z } from "zod";
import { serveExample } from "./_shared.ts";

const CreateUser = z.object({
  name: z.string().min(2),
  age: z.coerce.number().int().positive(),
});

const UserId = z.object({
  id: z.coerce.number().int().positive(),
});

const Search = z.object({
  q: z.string().min(1),
  page: z.coerce.number().int().min(1).default(1),
});

const createSchema = defineRouteSchemas({ body: CreateUser });
const findSchema = defineRouteSchemas({ params: UserId });
const searchSchema = defineRouteSchemas({ query: Search });

@Controller("/users")
class UsersController {
  // POST 默认 201；Schema 直接作为第二个参数。
  @Post("/", createSchema)
  create(ctx: RouteContext<typeof createSchema>) {
    return ctx.body; // 已转换为 number、已校验
  }

  @Get("/:id", findSchema)
  find(ctx: RouteContext<typeof findSchema, "/:id">) {
    return {
      raw: ctx.req.params?.id, // string（原始路径参数）
      parsed: ctx.params.id, // number（校验后）
    };
  }

  @Get("/search", searchSchema)
  search(ctx: RouteContext<typeof searchSchema, "/search">) {
    return ctx.query;
  }
}

const feature = defineModule({
  name: "Validation",
  providers: [UsersController],
});

await serveExample({
  name: "Validation",
  feature,
  controllers: [UsersController],
});
