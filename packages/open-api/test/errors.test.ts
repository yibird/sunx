import { expect, test } from "bun:test";
import { OPENAPI_ERROR_CODES, OpenApiDefinitionError, OpenApiError } from "../index.ts";

test("OpenAPI error codes are frozen, unique and stable", () => {
  expect(Object.isFrozen(OPENAPI_ERROR_CODES)).toBe(true);
  expect(OPENAPI_ERROR_CODES).toEqual({
    OpenApi: "SXO6000",
    Definition: "SXO6001",
  });
  const values = Object.values(OPENAPI_ERROR_CODES);
  expect(new Set(values).size).toBe(values.length);

  const root = new Error("root");
  const base = new OpenApiError("base", { cause: root });
  const definition = new OpenApiDefinitionError("bad definition", { cause: root });
  expect(base.code).toBe("SXO6000");
  expect(definition.code).toBe("SXO6001");
  expect(definition).toBeInstanceOf(OpenApiError);
  expect(definition.name).toBe("OpenApiDefinitionError");
  expect(definition.cause).toBe(root);
});
