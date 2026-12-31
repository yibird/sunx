import { expect, test } from "bun:test";
import { createGraphQLApp } from "../src/index.ts";

test("graphql executes code-first queries and mutations over HTTP", async () => {
  await using app = await createGraphQLApp();
  await app.bootstrap();

  const list = (await (
    await app.inject({
      method: "POST",
      path: "/graphql",
      json: { query: "{ tasks { id title done } }" },
    })
  ).json()) as { data: { tasks: { id: string; title: string; done: boolean }[] } };
  expect(list.data.tasks).toEqual([{ id: "1", title: "Evaluate Sunx", done: false }]);

  const added = (await (
    await app.inject({
      method: "POST",
      path: "/graphql",
      json: { query: 'mutation { addTask(title: "Ship 0.1") { id title done } }' },
    })
  ).json()) as { data: { addTask: { id: string; title: string; done: boolean } } };
  expect(added.data.addTask).toEqual({ id: "2", title: "Ship 0.1", done: false });
});
