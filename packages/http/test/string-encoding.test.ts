import { expect, test } from "bun:test";
import { compileJsonSchemaSerializer } from "../src/validation/response-serializer.ts";

test("short and long schema strings agree with native escaping at the size boundary", () => {
  const serialize = compileJsonSchemaSerializer({
    type: "object",
    properties: { value: { type: "string" } },
  });
  for (const length of [0, 1, 30, 31, 32, 33, 1024]) {
    for (const suffix of ["", '"', "\\", "\0", "\n", "🪴", "\ud800", "\udc00", "中文"]) {
      const value = "x".repeat(length) + suffix;
      expect(serialize({ value, omitted: true })).toBe(JSON.stringify({ value }));
    }
  }
});
