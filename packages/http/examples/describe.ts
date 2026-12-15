import { Controller, describeController, Get, Post } from "@sunxjs/http";

@Controller("/items")
class ItemsController {
  @Get("/")
  list() {
    return [];
  }

  @Get("/:id")
  find() {
    return {};
  }

  @Post("/", { status: 201 })
  create() {
    return {};
  }
}

// 不实例化 Controller、不启动服务器，只读取路由元数据。
const routes = describeController(ItemsController, { moduleName: "Items" });
console.log(
  routes.map((route) => ({
    method: route.method,
    path: route.path,
    controller: route.controller,
    handler: route.handler,
    status: route.status,
  })),
);
