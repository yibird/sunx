import { expect, test } from "bun:test";
import type {
  AsyncModuleConfig,
  DynamicModule,
  InjectionToken,
  ResolvedDependencies,
} from "@sunxjs/core";
import * as openapi from "../index.ts";
import * as scalar from "../src/renderers/scalar/index.ts";
import * as swagger from "../src/renderers/swagger/index.ts";
import * as testing from "../src/testing/contracts.ts";

const ROOT_RUNTIME_EXPORTS = [
  "ASSET_CACHE_CONTROL",
  "ApiDoc",
  "ApiHidden",
  "ApiResponse",
  "ApiSecurity",
  "DOCUMENT_ELEMENT_ID",
  "DocumentSource",
  "OpenApiDefinitionError",
  "OpenApiError",
  "OpenApiExplorer",
  "OpenApiModule",
  "PackageAssets",
  "embedJson",
  "generateDocument",
  "generateDocumentAsync",
  "generateTypeScriptClient",
  "isOpenApiDocsRoute",
  "readDocument",
  "registerJsonSchemaConverter",
  "renderShell",
  "toYaml",
].sort();

const SCALAR_RUNTIME_EXPORTS = [
  "DEFAULT_SCALAR_OPTIONS",
  "MOUNT_ELEMENT_ID",
  "SCALAR_ASSETS",
  "SCALAR_CDN",
  "SCALAR_FILES",
  "SCALAR_THEMES",
  "ScalarRenderer",
  "renderScalarOptions",
  "renderScalarPage",
].sort();

const SWAGGER_RUNTIME_EXPORTS = [
  "DEFAULT_SWAGGER_OPTIONS",
  "MOUNT_ELEMENT_ID",
  "SWAGGER_ASSETS",
  "SWAGGER_CDN",
  "SWAGGER_FILES",
  "SwaggerRenderer",
  "renderSwaggerOptions",
  "renderSwaggerPage",
].sort();

const TESTING_RUNTIME_EXPORTS = ["DOCS_CONTRACT_DOCUMENT", "verifyDocsRendererContract"].sort();

test("@sunxjs/openapi root runtime public API is a reviewed, fixed surface", () => {
  expect(Object.keys(openapi).sort()).toEqual(ROOT_RUNTIME_EXPORTS);
  expect((openapi as Record<string, unknown>).default).toBeUndefined();
});

test("subpath runtime public APIs (scalar, swagger, testing) are fixed", () => {
  expect(Object.keys(scalar).sort()).toEqual(SCALAR_RUNTIME_EXPORTS);
  expect((scalar as Record<string, unknown>).default).toBeUndefined();

  expect(Object.keys(swagger).sort()).toEqual(SWAGGER_RUNTIME_EXPORTS);
  expect((swagger as Record<string, unknown>).default).toBeUndefined();

  expect(Object.keys(testing).sort()).toEqual(TESTING_RUNTIME_EXPORTS);
  expect((testing as Record<string, unknown>).default).toBeUndefined();
});

test("internal generator, metadata and controller helpers stay private", () => {
  const internals = [
    "buildDocsController",
    "buildOperation",
    "collectRouteInfos",
    "OpenApiDocs",
    "SchemaStore",
    "Warnings",
    "resolveOpenApiOptions",
    "resolveOpenApiAsyncOptions",
  ];
  for (const name of internals) expect(name in openapi).toBe(false);
});

test("OpenApiModule.forRoot returns DynamicModule and async types align with Core AsyncModuleConfig", () => {
  const dynamicMod = openapi.OpenApiModule.forRoot({
    title: "Contract",
    version: "1.0.0",
    controllers: [],
  });
  const asDynamic: DynamicModule = dynamicMod;
  expect(asDynamic.module).toBeDefined();
  expect("controllers" in dynamicMod).toBe(false);

  type AssertAssignable<To, _From extends To> = true;
  type _ForRootIsDynamic = AssertAssignable<
    DynamicModule,
    ReturnType<typeof openapi.OpenApiModule.forRoot>
  >;
  type _ForRootAsyncIsDynamic = AssertAssignable<
    DynamicModule,
    ReturnType<typeof openapi.OpenApiModule.forRootAsync>
  >;
  type _AsyncExtendsCore = AssertAssignable<
    AsyncModuleConfig<openapi.OpenApiAsyncResult, readonly [InjectionToken<string>]>,
    openapi.OpenApiAsyncOptions<readonly [InjectionToken<string>]>
  >;
  type _ResolvedDepsMatchesCore = AssertAssignable<
    ResolvedDependencies<readonly [InjectionToken<string>]>,
    openapi.ResolvedDeps<readonly [InjectionToken<string>]>
  >;
  const ok: [
    _ForRootIsDynamic,
    _ForRootAsyncIsDynamic,
    _AsyncExtendsCore,
    _ResolvedDepsMatchesCore,
  ] = [true, true, true, true];
  expect(ok).toEqual([true, true, true, true]);
});
