import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { Controller, Get, type JsonSchema } from "@sunxjs/http";
import {
  ApiDoc,
  ApiResponse,
  DocumentSource,
  generateDocument,
  generateDocumentAsync,
  type DocumentFragment,
  type OpenApiControllerEntry,
} from "../index.ts";

@ApiDoc({ tags: ["Generated"] })
@Controller("/ping")
class PingController {
  @Get("/")
  ping() {
    return null;
  }
}

const shared: JsonSchema = {
  $id: "Shared",
  type: "object",
  properties: { generated: { type: "boolean" } },
  required: ["generated"],
};

@Controller("/generated")
class GeneratedController {
  @ApiResponse({ 200: { description: "Generated", schema: shared } })
  @Get("/")
  index() {
    return null;
  }
}

const feature = defineModule({
  name: "Generated",
  providers: [PingController, GeneratedController],
});
const controllers = [
  { controller: PingController, module: feature },
  { controller: GeneratedController, module: feature },
] as const satisfies readonly OpenApiControllerEntry[];

const fragment: DocumentFragment = {
  paths: {
    "/external": {
      get: {
        operationId: "externalPing",
        responses: { "200": { description: "OK" } },
      },
    },
  },
  schemas: {
    ExternalModel: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    OrphanModel: { type: "string" },
  },
  tags: [{ name: "External", description: "External API" }],
  securitySchemes: {
    token: { type: "apiKey", name: "x-token", in: "header" },
  },
};

describe("document contributors", () => {
  test("merges fragments into paths, schemas, tags and security schemes", () => {
    const { document, warnings } = generateDocument({
      title: "API",
      version: "1",
      controllers,
      contribute: [fragment],
    });

    expect(Object.keys(document.paths)).toEqual(["/external", "/generated", "/ping"]);
    expect(document.paths["/external"]?.get).toEqual({
      operationId: "externalPing",
      responses: { "200": { description: "OK" } },
    });
    expect(document.tags).toEqual([
      { name: "External", description: "External API" },
      { name: "Generated" },
    ]);
    expect(document.components.schemas).toMatchObject({
      ExternalModel: {
        title: "ExternalModel",
        required: ["id"],
      },
      OrphanModel: { title: "OrphanModel", type: "string" },
      Shared: { title: "Shared", required: ["generated"] },
    });
    expect(document.components.securitySchemes).toEqual({
      token: { type: "apiKey", name: "x-token", in: "header" },
    });
    expect(warnings).toEqual([]);
  });

  test("keeps the generated or earlier definition on collisions", () => {
    const { document, warnings } = generateDocument({
      title: "API",
      version: "1",
      controllers,
      securitySchemes: { token: { type: "http", scheme: "bearer" } },
      contribute: [
        {
          paths: {
            "/ping": {
              get: { operationId: "shadow", responses: { "200": { description: "No" } } },
            },
          },
          schemas: {
            Shared: { type: "object", properties: { external: { type: "string" } } },
          },
          securitySchemes: {
            token: { type: "apiKey", name: "x-token", in: "header" },
          },
        },
        {
          schemas: {
            OrphanModel: { type: "number" },
          },
        },
      ],
    });

    expect(document.paths["/ping"]?.get?.operationId).toBe("PingController_ping");
    expect(document.components.schemas["Shared"]).toMatchObject({
      properties: { generated: { type: "boolean" } },
    });
    expect(document.components.securitySchemes).toEqual({
      token: { type: "http", scheme: "bearer" },
    });
    expect(document.components.schemas["OrphanModel"]).toMatchObject({ type: "number" });
    expect(warnings.some((warning) => warning.includes('described "/ping"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('redefined schema "Shared"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('redefined security scheme "token"'))).toBe(
      true,
    );
  });

  test("accepts functions and DocumentSource objects", () => {
    const fromFunction = generateDocument({
      title: "API",
      version: "1",
      controllers: [],
      contribute: [() => fragment],
    });
    expect(fromFunction.document.paths["/external"]).toBeDefined();

    class SyncDocs extends DocumentSource {
      contribute(): DocumentFragment {
        return fragment;
      }
    }
    const fromSource = generateDocument({
      title: "API",
      version: "1",
      controllers: [],
      contribute: [new SyncDocs()],
    });
    expect(fromSource.document.components.schemas["ExternalModel"]).toBeDefined();
    expect(fromSource.warnings.some((warning) => warning.includes("no operations"))).toBe(false);
  });

  test("supports asynchronous contributors only in the async entrypoint", async () => {
    const asyncFragment: DocumentFragment = {
      paths: {
        "/async": {
          get: { operationId: "async", responses: { "200": { description: "OK" } } },
        },
      },
    };

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        contribute: [async () => asyncFragment],
      }),
    ).toThrow(/returned a Promise/);

    const generated = await generateDocumentAsync({
      title: "API",
      version: "1",
      controllers: [],
      contribute: [async () => asyncFragment],
    });
    expect(generated.document.paths["/async"]).toBeDefined();

    class AsyncDocs extends DocumentSource {
      async contribute(): Promise<DocumentFragment> {
        return asyncFragment;
      }
    }
    const fromSource = await generateDocumentAsync({
      title: "API",
      version: "1",
      controllers: [],
      contribute: [new AsyncDocs()],
    });
    expect(fromSource.document.paths["/async"]).toBeDefined();
  });

  test("isolates contributor failures and invalid fragments as warnings", () => {
    const { document, warnings } = generateDocument({
      title: "API",
      version: "1",
      controllers: [],
      contribute: [
        () => {
          throw new Error("boom");
        },
        { paths: [] as never },
        {
          paths: {
            relative: {},
            "/bad-item": "nope" as never,
          },
          schemas: {
            "Bad Name": { type: "string" },
            Broken: "nope" as never,
          },
          tags: [{} as never],
          securitySchemes: { bad: {} as never },
        },
        () => "not-an-object" as never,
        {
          schemas: {
            Missing: { $ref: "#/components/schemas/NotThere" },
          },
        },
      ],
    });

    expect(document.paths).toEqual({});
    expect(warnings.some((warning) => warning.includes("threw and was skipped: boom"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("invalid paths"))).toBe(true);
    expect(warnings.some((warning) => warning.includes('path "relative"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('invalid path item for "/bad-item"'))).toBe(
      true,
    );
    expect(warnings.some((warning) => warning.includes('invalid schema "Bad Name"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('invalid schema "Broken"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes("invalid tag"))).toBe(true);
    expect(warnings.some((warning) => warning.includes('invalid security scheme "bad"'))).toBe(
      true,
    );
    expect(warnings.some((warning) => warning.includes("did not return an object"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("Unresolved $ref(s)"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("no operations"))).toBe(true);
  });

  test("is deterministic with asynchronous contributions", async () => {
    const options = {
      title: "API",
      version: "1",
      controllers,
      contribute: [async () => fragment],
    } as const;
    const first = await generateDocumentAsync(options);
    const second = await generateDocumentAsync(options);
    expect(JSON.stringify(first.document)).toBe(JSON.stringify(second.document));
    expect(first.warnings).toEqual(second.warnings);
  });

  test("validates the contribute option itself", () => {
    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        contribute: "nope" as never,
      }),
    ).toThrow(/contribute must be an array/);
  });
});
