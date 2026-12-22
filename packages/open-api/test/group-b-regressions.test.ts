import { expect, test } from "bun:test";
import { createSchemaAdapter, type MetadataKey, type RouteInfo } from "@sunxjs/http";
import { OpenApiExplorer, OpenApiModule } from "../index.ts";
import { generateDocumentFromRoutes } from "../src/generate/document.ts";
import { VALIDATION_ERROR } from "../src/generate/responses.ts";
import { resolveDocumentInfo } from "../src/options/resolve.ts";

test("auto-detects Symbol.for('sunx:auth:route') metadata, emits security + 401/403 and security: [] for public routes", () => {
  const authKey = Symbol.for("sunx:auth:route") as MetadataKey<unknown>;
  const emptyMeta = new Map() as RouteInfo["metadata"];
  const protectedMeta = new Map([
    [authKey, { public: false, roles: ["admin"] }],
  ]) as RouteInfo["metadata"];
  const publicMeta = new Map([[authKey, { public: true }]]) as RouteInfo["metadata"];

  const routes: RouteInfo[] = [
    {
      method: "GET",
      path: "/items",
      controller: "ItemsController",
      handler: "list",
      module: "App",
      metadata: emptyMeta,
      sse: false,
    },
    {
      method: "POST",
      path: "/items",
      controller: "ItemsController",
      handler: "create",
      module: "App",
      metadata: protectedMeta,
      sse: false,
    },
    {
      method: "GET",
      path: "/health",
      controller: "ItemsController",
      handler: "health",
      module: "App",
      metadata: publicMeta,
      sse: false,
    },
  ];

  const { document } = generateDocumentFromRoutes(
    routes,
    resolveDocumentInfo({ title: "Auth API", version: "1.0.0" }),
  );
  expect(document.components.securitySchemes?.bearerAuth).toEqual({
    type: "http",
    scheme: "bearer",
  });
  expect(document.paths["/items"]?.post?.security).toEqual([{ bearerAuth: [] }]);
  expect(document.paths["/items"]?.post?.responses["401"]).toEqual({
    description: "Unauthorized",
  });
  expect(document.paths["/items"]?.post?.responses["403"]).toEqual({
    description: "Forbidden",
  });
  expect(document.paths["/health"]?.get?.security).toEqual([]);
  expect(document.paths["/health"]?.get?.responses["401"]).toBeUndefined();
});

test("uses RouteInfo.limits for multipart/form-data, RouteInfo.response schemas, and integer/string VALIDATION_ERROR path items", () => {
  const bodyAdapter = createSchemaAdapter((v) => ({ value: v }), {
    jsonSchema: { type: "object", properties: { file: { type: "string" } } },
  });
  const responseAdapter = createSchemaAdapter((v) => ({ value: v }), {
    jsonSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  });

  const route = {
    method: "POST" as const,
    path: "/upload",
    controller: "UploadController",
    handler: "upload",
    module: "App",
    metadata: new Map() as RouteInfo["metadata"],
    sse: false,
    jsonSchema: { body: bodyAdapter.jsonSchema },
    limits: { maxFileSize: 1024 },
    response: responseAdapter,
  } as RouteInfo;

  const { document } = generateDocumentFromRoutes(
    [route],
    resolveDocumentInfo({ title: "Upload API", version: "1.0.0" }),
  );

  const op = document.paths["/upload"]?.post;
  expect(op?.requestBody?.content["multipart/form-data"]).toBeDefined();
  expect(op?.responses["201"]?.content?.["application/json"]?.schema).toBeDefined();

  const valSchema = document.components.schemas[VALIDATION_ERROR] as {
    properties: {
      details: {
        properties: {
          issues: {
            items: { properties: { path: { items: unknown } } };
          };
        };
      };
    };
  };
  expect(valSchema.properties.details.properties.issues.items.properties.path.items).toEqual({
    anyOf: [{ type: "string" }, { type: "integer" }],
  });
});

test("OpenApiModule exposes rootToken: OpenApiExplorer", () => {
  const mod = OpenApiModule.forRoot({
    title: "RootToken API",
    version: "1.0.0",
    controllers: [],
  });
  expect(mod.rootToken).toBe(OpenApiExplorer);
});
