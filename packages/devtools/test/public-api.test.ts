import { expect, test } from "bun:test";
import * as devtools from "../index.ts";

const RUNTIME_EXPORTS = ["DEVTOOLS_COLLECTOR", "DevToolsCollector", "DevToolsModule"].sort();

test("@sunxjs/devtools runtime public API is fixed with no default export", () => {
  expect(Object.keys(devtools).sort()).toEqual(RUNTIME_EXPORTS);
  expect((devtools as Record<string, unknown>).default).toBeUndefined();
});
