import { expect, test } from "bun:test";
import { invokeCli } from "../src/index.ts";

test("cli supports add --list, doctor --json, routes --json, and graph --mermaid on real project", async () => {
  const cwd = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

  const list = await invokeCli(["add", "--list"], cwd);
  expect(list.code).toBe(0);
  expect(list.stdout).toContain("@sunxjs/mcp");

  const doc = await invokeCli(["doctor", "--json"], cwd);
  expect(doc.code).toBe(0);
  expect((JSON.parse(doc.stdout) as { ok: boolean }).ok).toBe(true);

  const routes = await invokeCli(["routes", "--entry", "src/index.ts", "--json"], cwd);
  expect(routes.code).toBe(0);
  expect(routes.stdout).toContain("/api/ping");

  const graph = await invokeCli(["graph", "--entry", "src/index.ts", "--mermaid"], cwd);
  expect(graph.code).toBe(0);
  expect(graph.stdout).toContain("graph TD");
});
