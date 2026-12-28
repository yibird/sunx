import { isArray, isBoolean, isRecord, isString } from "@sunxjs/core/internal";
import {
  createMetadataKey,
  type HttpSchema,
  type JsonSchema,
  type MetadataKey,
  type ReadonlyMetadataMap,
  type RouteInfo,
} from "@sunxjs/http";
import type { SecurityRequirement } from "./types.ts";

export interface ApiDocMeta {
  readonly summary?: string;
  readonly description?: string;
  /** 覆盖由 Controller 类名推导出的标签；空数组表示显式不设置标签。 */
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
  /** 覆盖请求体媒体类型（如 `multipart/form-data`、`application/x-www-form-urlencoded`、`text/plain`、`application/octet-stream`）。 */
  readonly bodyContentType?: string;
}

export interface ApiResponseMeta {
  readonly description?: string;
  /** Standard Schema、SchemaAdapter 或手写 JSON Schema。 */
  readonly schema?: HttpSchema | JsonSchema;
  /** 默认 application/json。 */
  readonly contentType?: string;
}

export type ApiResponsesMeta = Readonly<Record<string, ApiResponseMeta>>;

/**
 * 类级与方法级使用不同的键，`RouteInfo.metadata` 才不会在方法覆盖类值时丢掉类级信息。
 * 读取时按字段（ApiDoc）或按状态码（ApiResponse）合并。
 */
export const API_DOC_CLASS = createMetadataKey<ApiDocMeta>("sunx.openapi:doc:class");
export const API_DOC_METHOD = createMetadataKey<ApiDocMeta>("sunx.openapi:doc:method");
export const API_RESPONSE_CLASS = createMetadataKey<ApiResponsesMeta>(
  "sunx.openapi:response:class",
);
export const API_RESPONSE_METHOD = createMetadataKey<ApiResponsesMeta>(
  "sunx.openapi:response:method",
);
export const API_SECURITY_CLASS = createMetadataKey<readonly SecurityRequirement[]>(
  "sunx.openapi:security:class",
);
export const API_SECURITY_METHOD = createMetadataKey<readonly SecurityRequirement[]>(
  "sunx.openapi:security:method",
);
export const API_HIDDEN = createMetadataKey<boolean>("sunx.openapi:hidden");
export const OPENAPI_DOCS = createMetadataKey<boolean>("sunx.openapi:docs");

const stringOr = (value: unknown): string | undefined => (isString(value) ? value : undefined);

const nonEmptyStringOr = (value: unknown): string | undefined =>
  isString(value) && value.trim() !== "" ? value.trim() : undefined;

const stringsOf = (value: unknown): readonly string[] | undefined =>
  isArray(value) ? value.filter((entry): entry is string => isString(entry)) : undefined;

const metaOf = <T>(
  record: ReadonlyMetadataMap | ReadonlyMap<MetadataKey, unknown> | undefined,
  key: MetadataKey<T>,
): unknown => record?.get(key);

/** 读取单条 ApiDoc；字段类型不对时忽略该字段，不让脏元数据污染整份文档。 */
export const apiDocOf = (
  record: ReadonlyMetadataMap | ReadonlyMap<MetadataKey, unknown> | undefined,
  key: MetadataKey<ApiDocMeta>,
): ApiDocMeta => {
  const value = metaOf(record, key);
  if (!isRecord(value)) return {};

  const summary = stringOr(value["summary"]);
  const description = stringOr(value["description"]);
  const tags = stringsOf(value["tags"]);
  const deprecated = value["deprecated"];
  const bodyContentType = nonEmptyStringOr(value["bodyContentType"]);

  return {
    ...(summary === undefined ? {} : { summary }),
    ...(description === undefined ? {} : { description }),
    ...(tags === undefined ? {} : { tags: Object.freeze([...tags]) }),
    // 保留显式的布尔值 false，使方法级 @ApiDoc({ deprecated: false }) 能覆盖类级 deprecated: true
    ...(isBoolean(deprecated) ? { deprecated } : {}),
    ...(bodyContentType === undefined ? {} : { bodyContentType }),
  };
};

/** 类级和方法级按字段合并，方法级优先。 */
export const apiDocFor = (route: RouteInfo): ApiDocMeta => ({
  ...apiDocOf(route.metadata, API_DOC_CLASS),
  ...apiDocOf(route.metadata, API_DOC_METHOD),
});

const responseEntry = (value: unknown): ApiResponseMeta | undefined => {
  if (!isRecord(value)) return undefined;
  const description = stringOr(value["description"]);
  const contentType = stringOr(value["contentType"]);
  const schema = value["schema"];
  return {
    ...(description === undefined ? {} : { description }),
    ...(contentType === undefined ? {} : { contentType }),
    ...(schema === undefined ? {} : { schema: schema as HttpSchema | JsonSchema }),
  };
};

const responsesOf = (
  record: ReadonlyMetadataMap | ReadonlyMap<MetadataKey, unknown> | undefined,
  key: MetadataKey<ApiResponsesMeta>,
): ApiResponsesMeta => {
  const value = metaOf(record, key);
  if (!isRecord(value)) return {};
  const output: Record<string, ApiResponseMeta> = {};
  for (const [status, entry] of Object.entries(value)) {
    const parsed = responseEntry(entry);
    if (parsed !== undefined) output[status] = parsed;
  }
  return output;
};

/** 类级和方法级按状态码合并，方法级同状态覆盖类级。 */
export const apiResponsesFor = (route: RouteInfo): ApiResponsesMeta => ({
  ...responsesOf(route.metadata, API_RESPONSE_CLASS),
  ...responsesOf(route.metadata, API_RESPONSE_METHOD),
});

const securityOf = (value: unknown): readonly SecurityRequirement[] | undefined => {
  if (!isArray(value)) return undefined;
  const output: SecurityRequirement[] = [];
  for (const requirement of value) {
    if (!isRecord(requirement)) return undefined;
    const normalized: Record<string, readonly string[]> = {};
    for (const [name, scopes] of Object.entries(requirement)) {
      if (!isArray(scopes) || !scopes.every((scope) => isString(scope))) {
        return undefined;
      }
      normalized[name] = Object.freeze([...scopes]);
    }
    output.push(Object.freeze(normalized));
  }
  return Object.freeze(output);
};

export interface ExternalAuthRouteMeta {
  readonly public: boolean;
  readonly realms?: readonly string[];
  readonly roles?: readonly string[];
  readonly permissions?: readonly string[];
}

export const AUTH_ROUTE_META_KEY = Symbol.for("sunx:auth:route");

/** 读取 `@sunxjs/auth` 通过 `Symbol.for("sunx:auth:route")` 写入的跨包路由鉴权元数据。 */
export const authRouteFor = (route: RouteInfo): ExternalAuthRouteMeta | undefined => {
  const raw = (route.metadata as ReadonlyMap<symbol, unknown>).get(AUTH_ROUTE_META_KEY);
  if (!isRecord(raw) || !isBoolean(raw["public"])) return undefined;
  const realms = stringsOf(raw["realms"]);
  const roles = stringsOf(raw["roles"]);
  const permissions = stringsOf(raw["permissions"]);
  return {
    public: raw["public"],
    ...(realms === undefined ? {} : { realms: Object.freeze([...realms]) }),
    ...(roles === undefined ? {} : { roles: Object.freeze([...roles]) }),
    ...(permissions === undefined ? {} : { permissions: Object.freeze([...permissions]) }),
  };
};

/**
 * 方法级声明优先于类级。`undefined` 表示没有声明（继承文档默认），
 * `[]` 表示显式无认证。必须区分 key 是否存在，所以不能只读值。
 */
export const securityFor = (
  route: RouteInfo,
  securitySchemes?: Readonly<Record<string, unknown>>,
): readonly SecurityRequirement[] | undefined => {
  if (route.metadata.has(API_SECURITY_METHOD)) {
    return securityOf(route.metadata.get(API_SECURITY_METHOD));
  }
  if (route.metadata.has(API_SECURITY_CLASS)) {
    return securityOf(route.metadata.get(API_SECURITY_CLASS));
  }
  const auth = authRouteFor(route);
  if (auth === undefined) return undefined;
  if (auth.public) return Object.freeze([]);
  const schemeNames = securitySchemes ? Object.keys(securitySchemes) : [];
  const defaultScheme = schemeNames.includes("bearerAuth")
    ? "bearerAuth"
    : (schemeNames[0] ?? "bearerAuth");
  if (auth.realms && auth.realms.length > 0) {
    return Object.freeze(
      auth.realms.map((realm) => {
        const scheme = schemeNames.includes(realm) ? realm : defaultScheme;
        return Object.freeze({ [scheme]: Object.freeze([]) });
      }),
    );
  }
  return Object.freeze([Object.freeze({ [defaultScheme]: Object.freeze([]) })]);
};

/**
 * 跨包 OpenAPI 隐藏约定符号：框架内部控制器（如 `@sunxjs/devtools`、`@sunxjs/mcp`）
 * 可在 `defineController({ metadata: [[Symbol.for("sunx:openapi:exclude"), true]] })` 中声明，
 * 无需依赖 `@sunxjs/openapi` 即可从生成的文档与标签中自动排除。
 */
export const OPENAPI_EXCLUDE_META_KEY = Symbol.for("sunx:openapi:exclude");

export const isHidden = (route: RouteInfo): boolean =>
  route.metadata.get(API_HIDDEN) === true ||
  (route.metadata as ReadonlyMap<symbol, unknown>).get(OPENAPI_EXCLUDE_META_KEY) === true;

export const isOpenApiDocsRoute = (route: RouteInfo): boolean =>
  route.metadata.get(OPENAPI_DOCS) === true;
