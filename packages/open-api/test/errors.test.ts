import { expect, test } from "bun:test";
import { OpenApiDefinitionError, OpenApiError } from "../index.ts";

test("OpenAPI error hierarchy preserves cause and names", () => {
  const root = new Error("root");
  const base = new OpenApiError("base", { cause: root });
  const definition = new OpenApiDefinitionError("bad definition", { cause: root });
  expect(base).toBeInstanceOf(Error);
  expect(base.name).toBe("OpenApiError");
  expect(base.cause).toBe(root);
  expect(definition).toBeInstanceOf(OpenApiError);
  expect(definition.name).toBe("OpenApiDefinitionError");
  expect(definition.cause).toBe(root);
});
