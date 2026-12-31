import { expect, test } from "bun:test";
import { createMcpApp } from "../src/index.ts";

test("mcp exposes DI-backed tools, Zod validation, and URI template resources over HTTP", async () => {
  await using app = await createMcpApp();
  await app.bootstrap();

  const created = (await (
    await app.inject({
      method: "POST",
      path: "/mcp",
      json: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_ticket", arguments: { title: "Docs feedback" } },
      },
    })
  ).json()) as { result: { structuredContent: { id: string; title: string } } };
  expect(created.result.structuredContent).toEqual({ id: "T-2", title: "Docs feedback" });

  const read = (await (
    await app.inject({
      method: "POST",
      path: "/mcp",
      json: {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "tickets://T-2" },
      },
    })
  ).json()) as { result: { contents: { text: string }[] } };
  expect(JSON.parse(read.result.contents[0]!.text)).toEqual({
    id: "T-2",
    title: "Docs feedback",
  });
});
