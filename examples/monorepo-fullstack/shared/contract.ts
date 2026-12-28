import { defineHttpContract } from "@sunxjs/http/client";
import { z } from "zod";

export const TodoSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
});

export const todosContract = defineHttpContract({
  list: {
    method: "GET",
    path: "/api/todos",
    response: z.array(TodoSchema),
  },
  create: {
    method: "POST",
    path: "/api/todos",
    body: z.object({ title: z.string().min(1) }),
    response: TodoSchema,
  },
  toggle: {
    method: "PATCH",
    path: "/api/todos/:id",
    response: TodoSchema,
  },
});
