import { expect, test } from "bun:test";
import { HttpFactory } from "@sunxjs/http";
import { HttpClientError } from "@sunxjs/http/client";
import { FullstackApiModule } from "../api/app.module.ts";
import { createTodoApiClient } from "../web/client.ts";

test("monorepo-fullstack shares typed contract between API and client zero-port including errors", async () => {
  await using app = await HttpFactory.create(FullstackApiModule, { logger: false });
  const api = createTodoApiClient({
    baseUrl: "http://fullstack.local",
    fetch: (req) => app.inject(req),
  });

  const initial = await api.list();
  expect(initial.data.length).toBe(1);

  const created = await api.create({ body: { title: "Try MCP" } });
  expect(created.data.title).toBe("Try MCP");
  expect(created.data.done).toBe(false);

  const toggled = await api.toggle({ params: { id: created.data.id } });
  expect(toggled.data.done).toBe(true);

  await expect(api.toggle({ params: { id: "missing" } })).rejects.toBeInstanceOf(HttpClientError);
  await expect(api.create({ body: { title: "" } })).rejects.toBeInstanceOf(HttpClientError);
});
