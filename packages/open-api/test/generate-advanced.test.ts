import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  Get,
  Post,
  Sse,
  type JsonSchema,
  type StandardSchemaV1,
} from "@sunxjs/http";
import {
  ApiDoc,
  ApiResponse,
  generateDocument,
  registerJsonSchemaConverter,
  type OpenApiControllerEntry,
} from "../index.ts";

const schemaWith = (json: JsonSchema): StandardSchemaV1 => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
    jsonSchema: { input: () => json, output: () => json },
  },
});

const opaque: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "opaque",
    validate: (value) => ({ value }),
  },
};

const inputOnly: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "input-only",
    validate: (value) => ({ value }),
    jsonSchema: {
      input: () => ({ type: "string" }),
    },
  },
};

const noJson = createSchemaAdapter((value) => ({ value }));

const headerSchema = schemaWith({
  type: "object",
  properties: {
    "x-tenant": { type: "string", description: "Tenant id" },
    "content-type": { type: "string" },
  },
  required: ["x-tenant"],
});

const nonObjectQuery = schemaWith({ type: "string" });
const nonObjectHeaders = schemaWith({ type: "array", items: { type: "string" } });

describe("advanced operations", () => {
  @ApiDoc({ tags: [], deprecated: true })
  @ApiResponse({ 500: { description: "Server error" } })
  @Controller("/advanced")
  class AdvancedController {
    @Get("/*", { headers: headerSchema })
    list() {
      return null;
    }

    @Sse("/events")
    events() {
      return new Response(null);
    }

    @Get("/bad-query", { query: nonObjectQuery, headers: nonObjectHeaders })
    badQuery() {
      return null;
    }

    @Post("/missing", { params: opaque, body: opaque })
    missing() {
      return null;
    }

    @ApiResponse({ 201: { description: "Created" } })
    @Post("/created", { status: 201 })
    created() {
      return null;
    }

    @ApiResponse({ 200: { description: "Input only", schema: inputOnly } })
    @Get("/input-only")
    inputOnlyGet() {
      return null;
    }

    @ApiResponse({ 200: { description: "Adapter", schema: noJson } })
    @Get("/adapter")
    adapter() {
      return null;
    }

    @ApiResponse({ 200: { description: "Bad", schema: "nope" as never } })
    @Get("/bad-response-schema")
    badResponseSchema() {
      return null;
    }

    @Get("/status", { status: 299 })
    customStatus() {
      return null;
    }
  }

  const feature = defineModule({ name: "Advanced", providers: [AdvancedController] });
  const controllers = [
    { controller: AdvancedController, module: feature },
  ] as const satisfies readonly OpenApiControllerEntry[];
  const generated = generateDocument({
    title: "Advanced",
    version: "1",
    controllers,
  });
  const { document, warnings } = generated;

  test("documents wildcards, headers and reserved headers", () => {
    const operation = document.paths["/advanced/{wildcard}"]?.get;
    expect(operation?.parameters).toEqual([
      {
        name: "wildcard",
        in: "path",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "x-tenant",
        in: "header",
        required: true,
        description: "Tenant id",
        schema: { type: "string", description: "Tenant id" },
      },
    ]);
    expect(operation?.tags).toBeUndefined();
    expect(operation?.deprecated).toBe(true);
    expect(operation?.responses["500"]).toEqual({ description: "Server error" });
    expect(warnings.some((warning) => warning.includes('header "content-type"'))).toBe(true);
  });

  test("documents SSE and preserves class-level responses", () => {
    const events = document.paths["/advanced/events"]?.get;
    expect(events?.["x-sse"]).toBe(true);
    expect(events?.responses["200"]).toEqual({
      description: "Server-sent events",
      content: { "text/event-stream": { schema: { type: "string" } } },
    });
    expect(events?.responses["500"]).toEqual({ description: "Server error" });
  });

  test("warns and omits non-object parameter schemas", () => {
    const operation = document.paths["/advanced/bad-query"]?.get;
    expect(operation?.parameters).toBeUndefined();
    expect(warnings.some((warning) => warning.includes("query schema is not an object"))).toBe(
      true,
    );
    expect(warnings.some((warning) => warning.includes("headers schema is not an object"))).toBe(
      true,
    );
    expect(operation?.responses["400"]).toBeDefined();
  });

  test("warns for missing params JSON Schema and documents body permissively", () => {
    const operation = document.paths["/advanced/missing"]?.post;
    expect(operation?.parameters).toBeUndefined();
    const body = operation?.requestBody?.content["application/json"]?.schema;
    expect(typeof body?.["description"]).toBe("string");
    expect(body?.["description"] as string).toContain("validator did not provide JSON Schema");
    expect(warnings.some((warning) => warning.includes("params is declared"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("body is declared"))).toBe(true);
  });

  test("merges class and method ApiResponse by status and falls back status text", () => {
    const created = document.paths["/advanced/created"]?.post;
    expect(created?.responses["201"]).toEqual({ description: "Created" });
    expect(created?.responses["500"]).toEqual({ description: "Server error" });

    const custom = document.paths["/advanced/status"]?.get;
    expect(custom?.responses["299"]).toEqual({ description: "Success" });
  });

  test("degrades response schemas that cannot be converted", () => {
    for (const path of [
      "/advanced/input-only",
      "/advanced/adapter",
      "/advanced/bad-response-schema",
    ]) {
      const response = document.paths[path]?.get?.responses["200"];
      const schema = response?.content?.["application/json"]?.schema;
      expect(typeof schema?.["description"]).toBe("string");
    }
    expect(warnings.some((warning) => warning.includes("no JSON Schema output converter"))).toBe(
      true,
    );
    expect(warnings.some((warning) => warning.includes("SchemaAdapter has no jsonSchema"))).toBe(
      true,
    );
    expect(warnings.some((warning) => warning.includes("response schema is not an object"))).toBe(
      true,
    );
  });

  test("uses re-exported registerJsonSchemaConverter for opaque response schemas", () => {
    const customVendorSchema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "custom-openapi-vendor",
        validate: (value) => ({ value }),
      },
    };
    const unregister = registerJsonSchemaConverter("custom-openapi-vendor", (_schema, target) => ({
      type: "object",
      properties: {
        direction: { const: target },
      },
      required: ["direction"],
    }));

    try {
      @Controller("/converter")
      class ConverterController {
        @ApiResponse({ 200: { description: "Converted", schema: customVendorSchema } })
        @Get("/item")
        item() {
          return { direction: "output" };
        }
      }

      const { document: doc, warnings: w } = generateDocument({
        title: "Converter API",
        version: "1.0.0",
        controllers: [ConverterController],
      });
      expect(w).toEqual([]);
      expect(
        doc.paths["/converter/item"]?.get?.responses["200"]?.content?.["application/json"]?.schema,
      ).toEqual({
        type: "object",
        properties: { direction: { const: "output" } },
        required: ["direction"],
      });
    } finally {
      unregister();
    }
  });
});

describe("advanced schema normalization", () => {
  const badNameBody = {
    $ref: "#/$defs/Bad Name",
    $defs: {
      "Bad Name": {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    },
  } satisfies JsonSchema;

  const recursiveBody = {
    type: "object",
    properties: {
      id: { type: "string" },
      children: { type: "array", items: { $ref: "#" } },
    },
    required: ["id"],
  } satisfies JsonSchema;

  const recursiveQuery = {
    type: "object",
    properties: { child: { $ref: "#" } },
    required: ["child"],
  } satisfies JsonSchema;

  const namedRecursiveQuery = {
    $ref: "#/$defs/Node",
    $defs: {
      Node: {
        type: "object",
        properties: { child: { $ref: "#/$defs/Node" } },
        required: ["child"],
      },
    },
  } satisfies JsonSchema;

  const queryComponent = {
    $ref: "#/$defs/QueryOnly",
    $defs: {
      QueryOnly: {
        type: "object",
        properties: { limit: { type: "integer" } },
        required: ["limit"],
      },
    },
  } satisfies JsonSchema;

  const missingRefBody = { $ref: "#/components/schemas/Missing" } satisfies JsonSchema;

  @Controller("/schemas")
  class SchemasController {
    @Post("/bad-name", { body: schemaWith(badNameBody) })
    badName() {
      return null;
    }

    @Post("/recursive", { body: schemaWith(recursiveBody) })
    recursive() {
      return null;
    }

    @Get("/recursive-query", { query: schemaWith(recursiveQuery) })
    recursiveQuery() {
      return null;
    }

    @Get("/named-recursive-query", { query: schemaWith(namedRecursiveQuery) })
    namedRecursiveQuery() {
      return null;
    }

    @Get("/query-component", { query: schemaWith(queryComponent) })
    queryComponent() {
      return null;
    }

    @Post("/missing-ref", { body: schemaWith(missingRefBody) })
    missingRef() {
      return null;
    }
  }

  const feature = defineModule({ name: "Schemas", providers: [SchemasController] });
  const controllers = [
    { controller: SchemasController, module: feature },
  ] as const satisfies readonly OpenApiControllerEntry[];
  const generated = generateDocument({ title: "Schemas", version: "1", controllers });
  const { document, warnings } = generated;

  test("sanitizes invalid component names", () => {
    expect(document.components.schemas["Bad_Name"]).toMatchObject({ title: "Bad_Name" });
    expect(warnings.some((warning) => warning.includes('"Bad Name"'))).toBe(true);
    expect(
      document.paths["/schemas/bad-name"]?.post?.requestBody?.content["application/json"]?.schema,
    ).toEqual({ $ref: "#/components/schemas/Bad_Name" });
  });

  test("hoists recursive request bodies and rewrites the root self-reference", () => {
    const body =
      document.paths["/schemas/recursive"]?.post?.requestBody?.content["application/json"]?.schema;
    expect(body).toEqual({ $ref: "#/components/schemas/SchemasController_recursiveBody" });
    const component = document.components.schemas["SchemasController_recursiveBody"];
    expect(JSON.stringify(component)).not.toContain('"$ref":"#"');
    expect(JSON.stringify(component)).toContain(
      "#/components/schemas/SchemasController_recursiveBody",
    );
  });

  test("omits cyclic parameter schemas, including named recursive refs", () => {
    for (const path of ["/schemas/recursive-query", "/schemas/named-recursive-query"]) {
      const operation = document.paths[path]?.get;
      expect(operation?.parameters).toBeUndefined();
    }
    expect(warnings.some((warning) => warning.includes("cyclic and cannot be expanded"))).toBe(
      true,
    );
  });

  test("expands named query schemas and prunes their orphan components", () => {
    const operation = document.paths["/schemas/query-component"]?.get;
    expect(operation?.parameters?.[0]).toMatchObject({
      name: "limit",
      in: "query",
      required: true,
    });
    expect(document.components.schemas["QueryOnly"]).toBeUndefined();
  });

  test("reports unresolved external/root refs", () => {
    expect(warnings.some((warning) => warning.includes("unresolved root $ref"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("Unresolved $ref(s)"))).toBe(true);
  });
});

test("uses the output direction and contentType for response schemas", () => {
  const directional: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "directional",
      validate: (value) => ({ value }),
      jsonSchema: {
        input: () => ({
          type: "object",
          properties: { id: { type: "string" } },
          required: [],
        }),
        output: () => ({
          $id: "DirectionalOut",
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        }),
      },
    },
  };

  @Controller("/direction")
  class DirectionController {
    @ApiResponse({
      200: {
        description: "Text",
        contentType: "text/plain",
        schema: schemaWith({ type: "string" }),
      },
    })
    @Get("/text")
    text() {
      return null;
    }

    @ApiResponse({ 200: { description: "Output", schema: directional } })
    @Get("/output")
    output() {
      return null;
    }
  }

  const feature = defineModule({ name: "Direction", providers: [DirectionController] });
  const generated = generateDocument({
    title: "Direction",
    version: "1",
    controllers: [{ controller: DirectionController, module: feature }],
  });

  const text = generated.document.paths["/direction/text"]?.get?.responses["200"];
  expect(text?.content).toEqual({
    "text/plain": { schema: { type: "string" } },
  });

  const output = generated.document.paths["/direction/output"]?.get?.responses["200"];
  expect(output?.content?.["application/json"]?.schema).toEqual({
    $ref: "#/components/schemas/DirectionalOut",
  });
  expect(generated.document.components.schemas["DirectionalOut"]).toMatchObject({
    required: ["id"],
  });
});

test("keeps the first schema when names collide", () => {
  const first = {
    $id: "Same",
    type: "object",
    properties: { a: { type: "string" } },
    required: ["a"],
  } satisfies JsonSchema;
  const second = {
    $id: "Same",
    type: "object",
    properties: { b: { type: "string" } },
    required: ["b"],
  } satisfies JsonSchema;

  @Controller("/collide")
  class CollideController {
    @Post("/first", { body: schemaWith(first) })
    first() {
      return null;
    }

    @Post("/second", { body: schemaWith(second) })
    second() {
      return null;
    }
  }
  const feature = defineModule({ name: "Collide", providers: [CollideController] });
  const generated = generateDocument({
    title: "Collide",
    version: "1",
    controllers: [{ controller: CollideController, module: feature }],
  });

  expect(generated.document.components.schemas["Same"]).toMatchObject({
    properties: { a: { type: "string" } },
  });
  expect(generated.warnings.some((warning) => warning.includes('both named "Same"'))).toBe(true);
});

test("supports @ApiResponse(status, meta) shorthand overload", () => {
  const UserOut = schemaWith({
    $id: "ShorthandUser",
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
  });

  @Controller("/shorthand")
  class ShorthandController {
    @ApiResponse(200, { description: "Found user", schema: UserOut })
    @ApiResponse(404, { description: "Missing" })
    @Get("/:id")
    get() {
      return null;
    }
  }
  const feature = defineModule({ name: "Shorthand", providers: [ShorthandController] });
  const generated = generateDocument({
    title: "Shorthand",
    version: "1",
    controllers: [{ controller: ShorthandController, module: feature }],
  });
  const responses = generated.document.paths["/shorthand/{id}"]?.get?.responses;
  expect(responses?.["200"]?.description).toBe("Found user");
  expect(responses?.["200"]?.content?.["application/json"]?.schema).toEqual({
    $ref: "#/components/schemas/ShorthandUser",
  });
  expect(responses?.["404"]?.description).toBe("Missing");
});
