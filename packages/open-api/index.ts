export { registerJsonSchemaConverter } from "@sunxjs/http";
export type { JsonSchemaConverterFn } from "@sunxjs/http";

export { OpenApiModule } from "./src/module.ts";
export type {
  ControllerClass,
  DocsAuthorize,
  OpenApiAsyncOptions,
  OpenApiAsyncResult,
  OpenApiControllerEntry,
  OpenApiControllerInput,
  OpenApiOptions,
  ResolvedDeps,
} from "./src/options/types.ts";

export { OpenApiExplorer } from "./src/explorer.ts";
export { OpenApiDefinitionError, OpenApiError } from "./src/errors.ts";

export { ApiDoc, ApiHidden, ApiResponse, ApiSecurity } from "./src/decorators.ts";
export {
  isOpenApiDocsRoute,
  type ApiDocMeta,
  type ApiResponseMeta,
  type ApiResponsesMeta,
} from "./src/metadata.ts";

export { generateDocument, generateDocumentAsync } from "./src/generate/document.ts";
export { type GenerateDocumentOptions } from "./src/generate/contracts.ts";
export { generateTypeScriptClient, type GenerateClientOptions } from "./src/codegen/client.ts";
export { toYaml } from "./src/yaml.ts";

export type { AssetPackage } from "./src/assets.ts";
export { ASSET_CACHE_CONTROL, PackageAssets } from "./src/assets.ts";

export {
  DOCUMENT_ELEMENT_ID,
  embedJson,
  readDocument,
  renderShell,
  type ShellParts,
} from "./src/shell.ts";

export type { DocsRenderer, PageOptions, RendererAssets } from "./src/renderer.ts";

export { DocumentSource } from "./src/types.ts";
export type {
  ApiKeySecurityScheme,
  ComponentsObject,
  DocumentContributor,
  DocumentFragment,
  DocumentInfo,
  GeneratedDocument,
  HttpSecurityScheme,
  InfoObject,
  JsonSchema,
  MediaTypeObject,
  MutualTlsSecurityScheme,
  OAuth2SecurityScheme,
  OpenApiDocument,
  OpenIdConnectSecurityScheme,
  OperationKey,
  OperationObject,
  ParameterLocation,
  ParameterObject,
  PathItemObject,
  RequestBodyObject,
  ResponseObject,
  SecurityRequirement,
  SecuritySchemeObject,
  SecuritySchemeType,
  ServerObject,
  SpecVersion,
  TagGroup,
  TagObject,
} from "./src/types.ts";
