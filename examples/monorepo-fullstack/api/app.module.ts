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
  readonly #idempotentCreates = new Map<string, Todo>();
  readonly #idempotentToggles = new Map<string, Todo>();
  #nextId = 2;

  list() {
    return this.#items;
  }
  create(title: string, idempotencyKey?: string) {
    const key = idempotencyKey?.trim();
    if (key) {
      const existing = this.#idempotentCreates.get(key);
      if (existing) return existing;
    }
    const item = { id: String(this.#nextId++), title, done: false };
    this.#items.push(item);
    if (key) this.#idempotentCreates.set(key, item);
    return item;
  }
  toggle(id: string, idempotencyKey?: string) {
    const key = idempotencyKey?.trim();
    if (key) {
      const existing = this.#idempotentToggles.get(`${id}:${key}`);
      if (existing) return existing;
    }
    const item = this.#items.find((t) => t.id === id);
    if (!item) return undefined;
    item.done = !item.done;
    const snapshot = { ...item };
    if (key) this.#idempotentToggles.set(`${id}:${key}`, snapshot);
    return snapshot;
  }
}

export const TodoController = defineController(
  { name: "TodoController", path: "/api/todos", inject: [TodoStore] },
  (r, store) => {
    r.get("/", () => store.list());
    r.post("/", { body: z.object({ title: z.string().min(1) }) }, (ctx) =>
      store.create(ctx.valid.body.title, ctx.headers.get("idempotency-key") ?? undefined),
    );
    r.patch("/:id", (ctx) => {
      const updated = store.toggle(ctx.params.id, ctx.headers.get("idempotency-key") ?? undefined);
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
