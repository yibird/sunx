import { createToken, defineModule } from "@sunxjs/core";
import { defineController } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

interface Item {
  readonly id: string;
  readonly name: string;
}

const ITEMS_REPO = createToken<readonly Item[]>("example:items-repo");

const ItemsController = defineController(
  {
    path: "/items",
    inject: [ITEMS_REPO],
  },
  (r, items) => {
    r.get("/", () => items);
    r.get(
      "/:id",
      (ctx) => items.find((item) => item.id === ctx.params.id) ?? { id: ctx.params.id },
    );
    r.post("/", () => ({ id: "2", name: "Grace" })); // POST 默认 201
  },
);

const feature = defineModule({
  name: "DefineController",
  providers: [{ provide: ITEMS_REPO, useValue: [{ id: "1", name: "Ada" }] }, ItemsController],
});

await serveExample({
  name: "defineController",
  feature,
  controllers: [ItemsController],
});
