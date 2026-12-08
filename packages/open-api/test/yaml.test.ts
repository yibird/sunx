import { expect, test } from "bun:test";
import { toYaml } from "../index.ts";

const value = {
  openapi: "3.2.0",
  info: {
    title: "Payments: API",
    version: "1.0.0",
    description: 'line one\nline two "quoted" </script>',
  },
  tags: [{ name: "Users", parent: "System" }],
  "200": "numeric key",
  paths: {
    "/users/{id}": {
      get: {
        operationId: "UsersController_find",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "verbose", in: "query", schema: { type: "boolean" } },
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/User" },
              },
            },
          },
        },
      },
    },
  },
  scalars: [
    "plain",
    "with space",
    "true",
    "false",
    "null",
    "on",
    "yes",
    "2020-01-01",
    "#hash",
    "- dash",
    "",
    "ends with space ",
    "has: colon",
  ],
  emptyArray: [],
  emptyObject: {},
  nestedArrays: [
    [1, 2],
    ["a", "b"],
  ],
  objectArray: [
    { name: "first", value: 1 },
    { name: "second", nested: { ok: true } },
  ],
  enabled: true,
  count: 12.5,
  nothing: null,
  skipped: undefined,
};

test("serializes JSON-compatible values as block YAML", () => {
  const yaml = toYaml(value);
  expect(yaml).toContain("openapi: 3.2.0\n");
  expect(yaml).toContain('title: "Payments: API"');
  expect(yaml).toContain('description: "line one\\nline two \\"quoted\\" </script>"');
  expect(yaml).toContain('"200": "numeric key"');
  expect(yaml).toContain("emptyArray: []");
  expect(yaml).toContain("emptyObject: {}");
  expect(yaml).toContain("- name: first");
  expect(yaml).not.toContain("skipped");
});

test("round-trips through Bun.YAML.parse", () => {
  const parsed = Bun.YAML.parse(toYaml(value)) as Record<string, unknown>;
  const expected = Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  );
  expect(parsed).toEqual(expected);
});

test("handles top-level scalars and empty collections", () => {
  expect(Bun.YAML.parse(toYaml("hello"))).toBe("hello");
  expect(Bun.YAML.parse(toYaml("on"))).toBe("on");
  expect(Bun.YAML.parse(toYaml(""))).toBe("");
  expect(Bun.YAML.parse(toYaml(12))).toBe(12);
  expect(Bun.YAML.parse(toYaml(false))).toBe(false);
  expect(Bun.YAML.parse(toYaml(null))).toBe(null);
  expect(Bun.YAML.parse(toYaml([]))).toEqual([]);
  expect(Bun.YAML.parse(toYaml({}))).toEqual({});
});

test("output is deterministic", () => {
  expect(toYaml(value)).toBe(toYaml(value));
});
