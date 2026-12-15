import type { JsonSchema } from "@sunxjs/http";

export type { JsonSchema };

/** OpenAPI Server 对象，描述服务访问基址与可选说明。 */
export interface ServerObject {
  readonly url: string;
  readonly description?: string;
}

/** OpenAPI Info 对象，描述文档标题、版本与说明。 */
export interface InfoObject {
  readonly title: string;
  readonly version: string;
  readonly description?: string;
}

/** OpenAPI 参数位置枚举。 */
export type ParameterLocation = "path" | "query" | "header" | "cookie";

/** OpenAPI Parameter 对象，描述路径、查询、请求头或 Cookie 参数。 */
export interface ParameterObject {
  readonly name: string;
  readonly in: ParameterLocation;
  readonly required?: boolean;
  readonly description?: string;
  readonly schema: JsonSchema;
}

/** OpenAPI MediaType 对象，关联内容类型与其 JSON Schema。 */
export interface MediaTypeObject {
  readonly schema: JsonSchema;
}

/** OpenAPI RequestBody 对象，描述请求体必填性与按内容类型划分的 Schema。 */
export interface RequestBodyObject {
  readonly required: boolean;
  readonly content: Readonly<Record<string, MediaTypeObject>>;
}

/** OpenAPI Response 对象，描述响应说明与可选内容映射。 */
export interface ResponseObject {
  readonly description: string;
  readonly content?: Readonly<Record<string, MediaTypeObject>>;
}

/** 方案名 → scopes；空数组表示“需要认证、无额外 scopes”。 */
export type SecurityRequirement = Readonly<Record<string, readonly string[]>>;

/** OpenAPI 3.1/3.2 支持的安全方案类型。 */
export type SecuritySchemeType = "http" | "apiKey" | "oauth2" | "openIdConnect" | "mutualTLS";

/** HTTP 认证安全方案（如 Bearer JWT、Basic）。 */
export interface HttpSecurityScheme {
  readonly type: "http";
  readonly scheme: string;
  readonly bearerFormat?: string;
  readonly description?: string;
}

/** API Key 安全方案（Header / Query / Cookie）。 */
export interface ApiKeySecurityScheme {
  readonly type: "apiKey";
  readonly in: "header" | "query" | "cookie";
  readonly name: string;
  readonly description?: string;
}

/** OAuth2 安全方案；flows 结构按 OpenAPI 3.1/3.2 原样传递。 */
export interface OAuth2SecurityScheme {
  readonly type: "oauth2";
  readonly flows: Readonly<Record<string, unknown>>;
  readonly description?: string;
}

/** OpenID Connect 安全方案。 */
export interface OpenIdConnectSecurityScheme {
  readonly type: "openIdConnect";
  readonly openIdConnectUrl: string;
  readonly description?: string;
}

/** 双向 TLS 安全方案。 */
export interface MutualTlsSecurityScheme {
  readonly type: "mutualTLS";
  readonly description?: string;
}

/** OpenAPI SecurityScheme 判别联合对象；按 `type` 精确约束必填与专有字段。 */
export type SecuritySchemeObject =
  | HttpSecurityScheme
  | ApiKeySecurityScheme
  | OAuth2SecurityScheme
  | OpenIdConnectSecurityScheme
  | MutualTlsSecurityScheme;

/** OpenAPI Operation 对象，描述单条 HTTP 路由的完整文档元数据。 */
export interface OperationObject {
  readonly operationId: string;
  readonly tags?: readonly string[];
  readonly summary?: string;
  readonly description?: string;
  readonly deprecated?: boolean;
  readonly parameters?: readonly ParameterObject[];
  readonly requestBody?: RequestBodyObject;
  readonly responses: Readonly<Record<string, ResponseObject>>;
  /** 缺省表示继承文档默认；`[]` 表示显式无认证。 */
  readonly security?: readonly SecurityRequirement[];
  /** 标记该操作为 Server-Sent Events 流式端点。 */
  readonly "x-sse"?: true;
}

/** OpenAPI PathItem 支持的标准小写 HTTP 方法键。 */
export type OperationKey = "get" | "post" | "put" | "patch" | "delete" | "head" | "options";

/** OpenAPI PathItem 对象，按 HTTP 方法存放对应的 OperationObject。 */
export type PathItemObject = Partial<Record<OperationKey, OperationObject>>;

/** OpenAPI Components 对象，存放复用的 Schema 与安全方案定义。 */
export interface ComponentsObject {
  readonly schemas: Readonly<Record<string, JsonSchema>>;
  readonly securitySchemes?: Readonly<Record<string, SecuritySchemeObject>>;
}

/** OpenAPI Tag 对象；3.2.0 下可通过 `parent` 表达分组层级。 */
export interface TagObject {
  readonly name: string;
  readonly description?: string;
  /** 仅 OpenAPI 3.2 使用：所属 tag group 名称。 */
  readonly parent?: string;
}

/** 标签分组配置；3.1 输出为 `x-tagGroups`，3.2 转换为父子 `TagObject.parent`。 */
export interface TagGroup {
  readonly name: string;
  /** 仅 3.2 使用：写到 group 自身对应的顶层 tag 上。 */
  readonly description?: string;
  readonly tags: readonly string[];
}

/** 支持输出的 OpenAPI 规范版本。 */
export type SpecVersion = "3.1.0" | "3.2.0";

/** 生成器最终产出的 OpenAPI 3.1 / 3.2 根文档对象。 */
export interface OpenApiDocument {
  readonly openapi: SpecVersion;
  readonly info: InfoObject;
  readonly servers?: readonly ServerObject[];
  readonly tags: readonly TagObject[];
  /** 仅 3.1 输出；3.2 改用 `TagObject.parent`。 */
  readonly "x-tagGroups"?: readonly Omit<TagGroup, "description">[];
  /** 文档默认安全要求；缺省表示无默认认证要求。 */
  readonly security?: readonly SecurityRequirement[];
  readonly paths: Readonly<Record<string, PathItemObject>>;
  readonly components: ComponentsObject;
}

/** 外部库提供的文档片段；合并时优先保留路由发现结果，冲突隔离为 warning。 */
export interface DocumentFragment {
  readonly paths?: Readonly<Record<string, PathItemObject | Readonly<Record<string, unknown>>>>;
  readonly schemas?: Readonly<Record<string, JsonSchema>>;
  readonly tags?: readonly TagObject[];
  readonly securitySchemes?: Readonly<Record<string, SecuritySchemeObject>>;
}

/** 结构化文档贡献者基类；子类可同时作为 DI Token 注册到容器中。 */
export abstract class DocumentSource {
  abstract contribute(): DocumentFragment | Promise<DocumentFragment>;
}

/** 外部文档贡献者形态：静态片段、结构化 `DocumentSource` 或同步/异步函数。 */
export type DocumentContributor =
  | DocumentFragment
  | DocumentSource
  | (() => DocumentFragment | Promise<DocumentFragment>);

/** 生成文档所需的稳定元信息；与挂载路径、渲染器配置解耦。 */
export interface DocumentInfo {
  readonly title: string;
  readonly version: string;
  readonly description?: string;
  readonly servers?: readonly ServerObject[];
  readonly specVersion?: SpecVersion;
  readonly tagGroups?: readonly TagGroup[];
  /** 文档默认安全要求。 */
  readonly security?: readonly SecurityRequirement[];
  readonly securitySchemes?: Readonly<Record<string, SecuritySchemeObject>>;
  /** 路由发现看不到的外部文档片段。 */
  readonly contribute?: readonly DocumentContributor[];
}

/** 文档生成结果，包含确定性排序后的文档对象与去重后的生成警告列表。 */
export interface GeneratedDocument {
  readonly document: OpenApiDocument;
  readonly warnings: readonly string[];
}

/** PathItem 内 HTTP 方法的确定性输出顺序。 */
export const OPERATION_ORDER: readonly OperationKey[] = Object.freeze([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
]);

/** HTTP 大写方法名到 OpenAPI PathItem 小写键的映射表。 */
export const METHOD_KEYS: Readonly<Record<string, OperationKey>> = Object.freeze({
  GET: "get",
  POST: "post",
  PUT: "put",
  PATCH: "patch",
  DELETE: "delete",
  HEAD: "head",
  OPTIONS: "options",
});
