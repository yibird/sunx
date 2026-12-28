import { defineModule, Injectable } from "@sunxjs/core";
import { defineController, HttpModule } from "@sunxjs/http";
import { z } from "zod";

interface Todo {
  id: string;
  title: string;
  done: boolean;
}

@Injectable()
export class TodoStore {
  readonly #items: Todo[] = [{ id: "1", title: "Ship Sunx v0.1", done: false }];
  list() {
    return this.#items;
  }
  create(title: string) {
    const item = { id: String(this.#items.length + 1), title, done: false };
    this.#items.push(item);
    return item;
  }
  toggle(id: string) {
    const item = this.#items.find((t) => t.id === id);
    if (!item) return undefined;
    item.done = !item.done;
    return item;
  }
}

export const TodoController = defineController(
  { name: "TodoController", path: "/api/todos", inject: [TodoStore] },
  (r, store) => {
    r.get("/", () => store.list());
    r.post("/", { body: z.object({ title: z.string().min(1) }) }, ({ valid }) =>
      store.create(valid.body.title),
    );
    r.patch("/:id", ({ params }) => {
      const updated = store.toggle(params.id);
      return (
        updated ??
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      );
    });
  },
);

export const FullstackApiModule = defineModule({
  name: "FullstackApiModule",
  imports: [HttpModule.forRoot({ logRoutes: false, banner: false, session: false })],
  providers: [TodoStore, TodoController],
});
