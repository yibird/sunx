import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Delete,
  Get,
  Post,
  type JsonSchema,
  type StandardSchemaV1,
} from "@sunxjs/http";
import {
  ApiDoc,
  ApiHidden,
  ApiResponse,
  generateDocument,
  type OpenApiControllerEntry,
} from "../index.ts";

const schemaWith = (json: JsonSchema): StandardSchemaV1 => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
    jsonSchema: {
      input: () => json,
      output: () => json,
    },
  },
});

const opaque: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "opaque",
    validate: (value) => ({ value }),
  },
};

const paramsJson = {
  type: "object",
  properties: { id: { type: "string", description: "User id" } },
  required: ["id"],
} satisfies JsonSchema;

const queryJson = {
  type: "object",
  properties: { verbose: { type: "boolean", description: "Include details" } },
  required: ["verbose"],
} satisfies JsonSchema;

const bodyJson = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $ref: "#/$defs/CreateUser",
  $defs: {
    CreateUser: {
      type: "object",
      properties: {
        name: { type: "string" },
        tags: { type: "array", items: { $ref: "#/$defs/Tag" } },
      },
      required: ["name"],
    },
    Tag: {
      type: "object",
      properties: { label: { type: "string" } },
      required: ["label"],
    },
  },
} satisfies JsonSchema;

const publicUserJson = {
  $id: "PublicUser",
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id", "name"],
} satisfies JsonSchema;

const Params = schemaWith(paramsJson);
const Query = schemaWith(queryJson);
const Body = schemaWith(bodyJson);
const PublicUser = schemaWith(publicUserJson);

@ApiDoc({ tags: ["users"], description: "User management" })
@Controller("/users")
class UsersController {
  @ApiDoc({ summary: "Find user", description: "Reads one user." })
  @Get("/:id", { params: Params, query: Query })
  find() {
    return null;
  }

  @Post("/", { body: Body, status: 201 })
  @ApiResponse({
    201: { description: "Created user", schema: PublicUser },
    404: { description: "Not found" },
  })
  create() {
    return null;
  }

  @ApiHidden()
  @Get("/internal")
  internal() {
    return null;
  }

  @Delete("/:id", { params: Params, status: 204 })
  remove() {
    return null;
  }
}

@Controller("/opaque")
class OpaqueController {
  @Post("/", { body: opaque, query: opaque })
  create() {
    return null;
  }
}

const feature = defineModule({ name: "Feature", providers: [UsersController, OpaqueController] });

const controllers = [
  { controller: UsersController, module: feature },
  { controller: OpaqueController, module: feature },
] as const satisfies readonly OpenApiControllerEntry[];

const info = {
  title: "Payments",
  version: "1.4.0",
  description: "Generated from route schemas.",
  servers: [{ url: "https://api.example.com" }],
};

describe("generateDocument", () => {
  const generated = generateDocument({ ...info, controllers });
  const { document } = generated;

  test("emits OpenAPI 3.1 with sorted paths and tags", () => {
    expect(document.openapi).toBe("3.1.0");
    expect(document.info).toEqual({
      title: "Payments",
      version: "1.4.0",
      description: "Generated from route schemas.",
    });
    expect(document.servers).toEqual([{ url: "https://api.example.com" }]);
    expect(Object.keys(document.paths)).toEqual(["/opaque", "/users", "/users/{id}"]);
    expect(document.tags).toEqual([{ name: "Opaque" }, { name: "users" }]);
  });

  test("builds operations from route metadata", () => {
    const find = document.paths["/users/{id}"]?.get;
    expect(find?.operationId).toBe("UsersController_find");
    expect(find?.tags).toEqual(["users"]);
    expect(find?.summary).toBe("Find user");
    expect(find?.description).toBe("Reads one user.");
    expect(find?.parameters).toEqual([
      {
        name: "id",
        in: "path",
        required: true,
        description: "User id",
        schema: { type: "string", description: "User id" },
      },
      {
        name: "verbose",
        in: "query",
        required: true,
        description: "Include details",
        schema: { type: "boolean", description: "Include details" },
      },
    ]);
    expect(find?.responses["200"]).toEqual({ description: "OK" });
    expect(find?.responses["400"]?.content?.["application/json"]).toEqual({
      schema: { $ref: "#/components/schemas/ValidationError" },
    });
  });

  test("keeps both business and validation 400 schemas unless ApiResponse overrides them", () => {
    const response = { 400: schemaWith({ type: "string" }) };
    @Controller("/errors")
    class Errors {
      @Get("/both", { query: Query, response, status: 400 })
      both() {
        return "busy";
      }

      @ApiResponse({ 400: { description: "Custom error", schema: { type: "integer" } } })
      @Get("/custom", { query: Query, response })
      custom() {
        return null;
      }
    }
    const { paths } = generateDocument({ ...info, controllers: [Errors] }).document;
    expect(
      paths["/errors/both"]?.get?.responses[400]?.content?.["application/json"]?.schema,
    ).toEqual({
      anyOf: [{ type: "string" }, { $ref: "#/components/schemas/ValidationError" }],
    });
    expect(paths["/errors/custom"]?.get?.responses[400]).toEqual({
      description: "Custom error",
      content: { "application/json": { schema: { type: "integer" } } },
    });
  });

  test("lifts $defs into components and references request bodies", () => {
    const create = document.paths["/users"]?.post;
    expect(create?.requestBody).toEqual({
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/CreateUser" },
        },
      },
    });
    expect(document.components.schemas["CreateUser"]).toMatchObject({
      title: "CreateUser",
      type: "object",
      required: ["name"],
    });
    expect(document.components.schemas["Tag"]).toMatchObject({
      title: "Tag",
      type: "object",
      required: ["label"],
    });
    expect(JSON.stringify(document.components.schemas["CreateUser"])).not.toContain("#/$defs/");
  });

  test("documents response schemas with output JSON Schema", () => {
    const create = document.paths["/users"]?.post;
    expect(create?.responses["201"]).toEqual({
      description: "Created user",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/PublicUser" },
        },
      },
    });
    expect(create?.responses["404"]).toEqual({ description: "Not found" });
    expect(document.components.schemas["PublicUser"]).toMatchObject({
      title: "PublicUser",
      required: ["id", "name"],
    });
  });

  test("documents 204 without content and hides internal routes", () => {
    const remove = document.paths["/users/{id}"]?.delete;
    expect(remove?.responses["204"]).toEqual({ description: "No Content" });
    expect(remove?.responses["204"]).not.toHaveProperty("content");
    expect(remove?.parameters).toHaveLength(1);
    expect(document.paths["/users/{id}"]?.get?.operationId).not.toBe("UsersController_internal");
    expect(JSON.stringify(document)).not.toContain("/users/internal");
  });

  test("returns warnings for schemas without JSON Schema", () => {
    const opaqueOperation = document.paths["/opaque"]?.post;
    const description =
      opaqueOperation?.requestBody?.content["application/json"]?.schema["description"];
    expect(typeof description).toBe("string");
    expect(description as string).toContain("validator did not provide JSON Schema");
    expect(generated.warnings.some((warning) => warning.includes("body is declared"))).toBe(true);
    expect(generated.warnings.some((warning) => warning.includes("query is declared"))).toBe(true);
  });

  test("is deterministic", () => {
    const second = generateDocument({ ...info, controllers });
    expect(JSON.stringify(second.document)).toBe(JSON.stringify(document));
    expect(second.warnings).toEqual(generated.warnings);
  });
});

test("class and method ApiDoc compose per field", () => {
  const generated = generateDocument({ title: "API", version: "1", controllers });
  const find = generated.document.paths["/users/{id}"]?.get;
  expect(find?.tags).toEqual(["users"]);
  expect(find?.summary).toBe("Find user");
  expect(find?.description).toBe("Reads one user.");
});

const bodylessRouteStatuses = [204, 205, 304] as const;
const bodylessStatuses = [100, ...bodylessRouteStatuses] as const;

test.each([200, 201, ...bodylessRouteStatuses])(
  "documents a single route schema for status %i",
  (status) => {
    @Controller("/single")
    class SingleController {
      @Get("/", { status, response: PublicUser })
      read() {
        return null;
      }
    }

    const { document } = generateDocument({ ...info, controllers: [SingleController] });
    const response = document.paths["/single"]?.get?.responses[status];
    if (status === 200 || status === 201) {
      expect(response?.content?.["application/json"]?.schema).toEqual({
        $ref: "#/components/schemas/PublicUser",
      });
    } else {
      expect(response).toStrictEqual({ description: expect.any(String) });
      expect(document.components.schemas).not.toHaveProperty("PublicUser");
    }
  },
);

test("keeps status map entries without converting bodyless schemas", () => {
  @Controller("/mapped")
  class MappedController {
    @Get("/", {
      response: {
        100: opaque,
        200: PublicUser,
        201: PublicUser,
        204: opaque,
        205: opaque,
        304: opaque,
      },
    })
    read() {
      return null;
    }
  }

  const { document, warnings } = generateDocument({ ...info, controllers: [MappedController] });
  const responses = document.paths["/mapped"]?.get?.responses;
  for (const status of bodylessStatuses) {
    expect(responses?.[status]).toStrictEqual({ description: expect.any(String) });
  }
  for (const status of [200, 201]) {
    expect(responses?.[status]?.content?.["application/json"]?.schema).toEqual({
      $ref: "#/components/schemas/PublicUser",
    });
  }
  expect(warnings).toEqual([]);
});

test("preserves explicit descriptions for bodyless responses alongside response schemas", () => {
  @Controller("/explicit")
  class ExplicitController {
    @ApiResponse(205, { description: "Reset the form" })
    @ApiResponse(200, { schema: PublicUser })
    @Get("/")
    read() {
      return null;
    }
  }

  const { document } = generateDocument({ ...info, controllers: [ExplicitController] });
  const responses = document.paths["/explicit"]?.get?.responses;
  expect(responses?.[205]).toStrictEqual({ description: "Reset the form" });
  expect(responses?.[200]?.content?.["application/json"]?.schema).toEqual({
    $ref: "#/components/schemas/PublicUser",
  });
});

test.each(bodylessStatuses)("rejects explicit response schemas on %i", (status) => {
  @Controller("/bad")
  class BadController {
    @ApiResponse({ [status]: { schema: PublicUser } })
    @Get("/")
    bad() {
      return null;
    }
  }
  expect(() => generateDocument({ ...info, controllers: [BadController] })).toThrow(
    `@ApiResponse(${status}) cannot declare a response schema`,
  );
});

test("rejects invalid response statuses", () => {
  @Controller("/bad-status")
  class BadStatusController {
    @ApiResponse({ 42: { description: "Nope" } })
    @Get("/")
    bad() {
      return null;
    }
  }
  const statusFeature = defineModule({ name: "BadStatus", providers: [BadStatusController] });
  expect(() =>
    generateDocument({
      title: "API",
      version: "1",
      controllers: [{ controller: BadStatusController, module: statusFeature }],
    }),
  ).toThrow(/between 100 and 599/);
});

test("rejects duplicate routes and non-class controller tokens", () => {
  @Controller("/same")
  class FirstController {
    @Get("/")
    index() {
      return null;
    }
  }
  @Controller("/same")
  class SecondController {
    @Get("/")
    index() {
      return null;
    }
  }
  const duplicateFeature = defineModule({
    name: "Duplicate",
    providers: [FirstController, SecondController],
  });
  expect(() =>
    generateDocument({
      title: "API",
      version: "1",
      controllers: [
        { controller: FirstController, module: duplicateFeature },
        { controller: SecondController, module: duplicateFeature },
      ],
    }),
  ).toThrow(/Route collision: GET \/same/);

  expect(() =>
    generateDocument({
      title: "API",
      version: "1",
      controllers: [{ controller: "token" as never, module: duplicateFeature }],
    }),
  ).toThrow();
});

test("validates document info in the standalone generator", () => {
  expect(() => generateDocument({ title: "", version: "1", controllers: [] })).toThrow(
    /title must be a non-empty string/,
  );
  expect(() =>
    generateDocument({
      title: "API",
      version: "1",
      controllers: [],
      description: 1 as never,
    }),
  ).toThrow(/description must be a string/);
  expect(() =>
    generateDocument({
      title: "API",
      version: "1",
      controllers: [],
      servers: ["nope" as never],
    }),
  ).toThrow(/servers\[0\] must be an object/);
  expect(() =>
    generateDocument({
      title: "API",
      version: "1",
      controllers: "nope" as never,
    }),
  ).toThrow(/controllers must be an array/);
});

test("warns when there are no visible operations", () => {
  @ApiHidden()
  @Controller("/hidden")
  class HiddenController {
    @Get("/")
    index() {
      return null;
    }
  }
  const hiddenFeature = defineModule({ name: "Hidden", providers: [HiddenController] });
  const generated = generateDocument({
    title: "API",
    version: "1",
    controllers: [{ controller: HiddenController, module: hiddenFeature }],
  });
  expect(generated.document.paths).toEqual({});
  expect(generated.warnings[0]).toContain("has no operations");
});
