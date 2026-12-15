import { defineModule } from "@sunxjs/core";
import { defineController, type Input } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@defineController({
  path: "/items",
  routes: [
    { method: "GET", path: "/", handler: "list" },
    { method: "GET", path: "/:id", handler: "find" },
    { method: "POST", path: "/", handler: "create" }, // POST 默认 201
  ],
})
class ItemsController {
  list() {
    return [{ id: "1", name: "Ada" }];
  }

  find(input: Input<{}, "/:id">) {
    return { id: input.params.id };
  }

  create() {
    return { id: "2", name: "Grace" };
  }
}

const feature = defineModule({
  name: "DefineController",
  providers: [ItemsController],
});

await serveExample({
  name: "defineController",
  feature,
  controllers: [ItemsController],
});
