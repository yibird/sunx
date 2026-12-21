export { registerJsonSchemaConverter } from "@sunxjs/http";
export type { JsonSchemaConverterFn } from "@sunxjs/http";

export { OpenApiModule } from "./module.ts";
export type {
  ControllerClass,
  DocsAuthorize,
  OpenApiAsyncOptions,
  OpenApiAsyncResult,
  OpenApiControllerEntry,
  OpenApiControllerInput,
  OpenApiOptions,
  ResolvedDeps,
} from "./options.ts";

export { OpenApiExplorer } from "./explorer.ts";
export { OpenApiDefinitionError, OpenApiError } from "./errors.ts";

export { ApiDoc, ApiHidden, ApiResponse, ApiSecurity } from "./decorators.ts";
export {
  isOpenApiDocsRoute,
  type ApiDocMeta,
  type ApiResponseMeta,
  type ApiResponsesMeta,
} from "./metadata.ts";

export {
  generateDocument,
  generateDocumentAsync,
  type GenerateDocumentOptions,
} from "./generate/document.ts";
export { toYaml } from "./yaml.ts";

export type { AssetPackage } from "./assets.ts";
export { ASSET_CACHE_CONTROL, PackageAssets } from "./assets.ts";

export {
  DOCUMENT_ELEMENT_ID,
  embedJson,
  readDocument,
  renderShell,
  type ShellParts,
} from "./shell.ts";

export type { DocsRenderer, PageOptions, RendererAssets } from "./renderer.ts";

export { DocumentSource } from "./types.ts";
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
} from "./types.ts";
