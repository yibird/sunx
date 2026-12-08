import { expect, test } from "bun:test";
import {
  Controller,
  describeController,
  Get,
  HttpDefinitionError,
  type StandardSchemaV1,
} from "../index.ts";

const jsonSchema = {
  type: "object",
  properties: { verbose: { type: "boolean" } },
} as const;

const withJsonSchema: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
    jsonSchema: {
      input: () => jsonSchema,
      output: () => jsonSchema,
    },
  },
};

const withoutJsonSchema: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "opaque",
    validate: (value) => ({ value }),
  },
};

@Controller("/users")
class UsersController {
  constructor() {
    throw new Error("describeController must not construct controllers");
  }

  @Get("/:id", { query: withJsonSchema, status: 201 })
  find() {
    return null;
  }
}

@Controller("/other")
class OpaqueController {
  @Get("/", { body: withoutJsonSchema })
  create() {
    return null;
  }
}

test("describeController reads route metadata without constructing the controller", () => {
  const routes = describeController(UsersController, { moduleName: "UsersModule" });
  expect(routes).toHaveLength(1);
  const [route] = routes;
  expect(route?.method).toBe("GET");
  expect(route?.path).toBe("/users/:id");
  expect(route?.controller).toBe("UsersController");
  expect(route?.handler).toBe("find");
  expect(route?.module).toBe("UsersModule");
  expect(route?.status).toBe(201);
  expect(route?.jsonSchema?.query).toEqual(jsonSchema);
  expect(route?.jsonSchemaMissing).toBeUndefined();
});

test("describeController reports declared schemas without JSON Schema", () => {
  const [route] = describeController(OpaqueController);
  expect(route?.jsonSchema).toBeUndefined();
  expect(route?.jsonSchemaMissing).toEqual(["body"]);
});

test("describeController rejects non-class tokens", () => {
  expect(() => describeController("users" as never)).toThrow(HttpDefinitionError);
  expect(() => describeController(Symbol("users") as never)).toThrow(
    /requires a controller class token/,
  );
});
