import {
  defaultStatusFor,
  extractJsonSchema,
  HttpStatusText,
  type HttpSchema,
  type RouteInfo,
  type SchemaSource,
} from "@sunxjs/http";
import { OpenApiDefinitionError } from "../errors.ts";
import {
  apiDocFor,
  apiResponsesFor,
  authRouteFor,
  securityFor,
  type ApiDocMeta,
} from "../metadata.ts";
import type {
  JsonSchema,
  OperationObject,
  ParameterObject,
  RequestBodyObject,
  ResponseObject,
} from "../types.ts";
import { componentNameOf, isPlainObject, refTo } from "./refs.ts";
import { normalizeSchema, type NormalizedSchema, type SchemaStore } from "./schemas.ts";
import type { Warnings } from "./warnings.ts";

/** 请求输入校验失败（400）的共享错误模型组件名。 */
export const VALIDATION_ERROR = "ValidationError";

/** `@sunxjs/http` 抛出 `HttpValidationError` 时对应的标准 400 响应体 JSON Schema。 */
const VALIDATION_ERROR_SCHEMA: JsonSchema = Object.freeze({
  type: "object",
  description:
    "A declared params, query, headers or body schema rejected the request. Always a 400.",
  properties: {
    statusCode: { type: "integer", const: 400 },
    message: { type: "string" },
    details: {
      type: "object",
      properties: {
        issues: {
          type: "array",
          items: {
            type: "object",
            properties: {
              source: {
                type: "string",
                enum: ["params", "query", "headers", "body"],
              },
              path: {
                type: "array",
                items: {
                  anyOf: [{ type: "string" }, { type: "integer" }],
                },
              },
              message: { type: "string" },
            },
            required: ["source", "message"],
          },
        },
      },
      required: ["issues"],
    },
  },
  required: ["statusCode", "message", "details"],
});

/** OpenAPI 规范明文规定在 `in: "header"` 参数中忽略的保留请求头（小写比较）。 */
const RESERVED_HEADERS = new Set(["accept", "content-type", "authorization"]);

/** 合法 HTTP 状态码字符串键（严格三位 100-599，拒绝 `"200.0"`、`"0xC8"`、`" 200 "` 等隐式数字转换）。 */
const HTTP_STATUS_KEY = /^[1-5]\d\d$/;

const labelOf = (route: RouteInfo): string => `${route.controller}_${route.handler}`;

const statusText = (status: number): string =>
  (HttpStatusText as Readonly<Record<number, string>>)[status] ??
  (status < 400 ? "Success" : "Error");

interface ParsedPath {
  readonly template: string;
  readonly params: readonly string[];
}

/**
 * 统一解析路由路径，生成 OpenAPI 路径模板与去重后的路径参数名列表：
 * - 跳过孤立的 `:` 段，避免生成非法空占位符 `{}`；
 * - 预先保留所有显式 `:name` 参数名，确保通配符 `*` 不会与 `:wildcard` 撞名；
 * - 通配符或重复显式参数自动按 `_2`、`_3` 递增消解（如 `/files/:wildcard/*` -> `/files/{wildcard}/{wildcard_2}`）。
 */
const parsePath = (path: string): ParsedPath => {
  const segments = path.split("/");
  const explicitNames = new Set<string>();
  for (const segment of segments) {
    if (segment.startsWith(":") && segment.length > 1) {
      explicitNames.add(segment.slice(1));
    }
  }

  const used = new Set<string>();
  const params: string[] = [];

  const allocate = (base: string, avoidExplicit: boolean): string => {
    if (!used.has(base) && (!avoidExplicit || !explicitNames.has(base))) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    while (
      used.has(`${base}_${suffix}`) ||
      (avoidExplicit && explicitNames.has(`${base}_${suffix}`))
    ) {
      suffix += 1;
    }
    const name = `${base}_${suffix}`;
    used.add(name);
    return name;
  };

  const rendered = segments.map((segment) => {
    if (segment.startsWith(":") && segment.length > 1) {
      const name = allocate(segment.slice(1), false);
      params.push(name);
      return `{${name}}`;
    }
    if (segment === "*") {
      const name = allocate("wildcard", true);
      params.push(name);
      return `{${name}}`;
    }
    return segment;
  });

  return { template: rendered.join("/"), params };
};

/** `/users/:id` → `/users/{id}`；`/*` → `/{wildcard}`；自动消解重复与通配符撞名。 */
export const pathTemplate = (path: string): string => parsePath(path).template;

/** 路径参数完全由路径模板决定，与 `pathTemplate` 保持严格一致。 */
export const pathParamNames = (path: string): readonly string[] => parsePath(path).params;

/**
 * 将 OpenAPI 路径模板归一化为层级签名（如 `/users/{id}` 与 `/users/{userId}` 均为 `/users/{}`），
 * 用于检测 OpenAPI 3.1/3.2 规范禁止的等价模板路径冲突。
 */
export const canonicalPathTemplate = (template: string): string =>
  template.replace(/\{[^}]+\}/g, "{}");

/** `UsersController` 默认推导为标签 `Users`。 */
export const tagOf = (route: RouteInfo): string => {
  const stripped = route.controller.replace(/Controller$/, "");
  return stripped === "" ? route.controller || "API" : stripped;
};

const permissive = (reason: string): JsonSchema => ({
  description: `Not documented: ${reason}`,
});

/**
 * 识别 Standard Schema v1 对象或函数（如 ArkType 的 Schema 即为可调用函数，
 * 与 `@sunxjs/http/src/validation/schema.ts` 的 `isStandardSchema` 判定保持一致）。
 */
const hasStandardJsonSchema = (
  value: unknown,
): value is {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema?: {
      readonly input?: (options: { readonly target: string }) => JsonSchema;
      readonly output?: (options: { readonly target: string }) => JsonSchema;
    };
  };
} => {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const standard = (value as { "~standard"?: unknown })["~standard"];
  return (
    typeof standard === "object" &&
    standard !== null &&
    (standard as { version?: unknown }).version === 1
  );
};

/** 识别 `@sunxjs/http` 的 `SchemaAdapter`（同时兼容对象与函数形态）。 */
const hasAdapterJsonSchema = (value: unknown): value is { readonly jsonSchema?: JsonSchema } =>
  value !== null &&
  (typeof value === "object" || typeof value === "function") &&
  (value as { "~sunx.schema"?: unknown })["~sunx.schema"] === "adapter" &&
  typeof (value as { validate?: unknown }).validate === "function";

/**
 * 响应 Schema 只用于文档。Standard Schema 使用 output 方向；无法转换、抛错或返回非对象时
 * 均记录 warning 并降级为宽松 Schema，不阻断整体文档生成。
 */
const responseJsonSchema = (
  schema: HttpSchema | JsonSchema,
  label: string,
  warnings: Warnings,
): JsonSchema => {
  if (hasStandardJsonSchema(schema)) {
    const vendor = schema["~standard"].vendor;
    const output = schema["~standard"].jsonSchema?.output;
    if (typeof output === "function") {
      try {
        const converted = output({ target: "draft-2020-12" });
        if (isPlainObject(converted)) return converted;
        warnings.add(
          `${label}: response schema vendor "${vendor}" returned a non-object JSON Schema; the response body is documented as permissive.`,
        );
      } catch (error) {
        warnings.add(
          `${label}: response schema conversion failed - ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      return permissive(`"${vendor}" response schema could not be converted to JSON Schema.`);
    }
    if (typeof schema["~standard"].jsonSchema?.input !== "function") {
      const extracted = extractJsonSchema(schema as HttpSchema, "output");
      if (isPlainObject(extracted)) return extracted;
    }
    warnings.add(
      `${label}: response schema vendor "${vendor}" has no JSON Schema output converter; the response body is documented as permissive.`,
    );
    return permissive(`"${vendor}" response schema cannot be converted to JSON Schema.`);
  }

  if (hasAdapterJsonSchema(schema)) {
    const extracted = extractJsonSchema(schema as HttpSchema, "output");
    if (isPlainObject(extracted)) return extracted;
    warnings.add(
      `${label}: response SchemaAdapter has no jsonSchema; the response body is documented as permissive.`,
    );
    return permissive("the response SchemaAdapter did not provide a JSON Schema.");
  }

  if (isPlainObject(schema)) return schema;
  warnings.add(`${label}: response schema is not an object; it is documented as permissive.`);
  return permissive("the response schema is not a JSON Schema object.");
};

interface ObjectShape {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
}

/** 从归一化后的参数 Schema 中提取顶层 `properties` 与 `required`；遇到循环、失效引用或非对象时记录 warning。 */
const objectShape = (
  normalized: NormalizedSchema,
  label: string,
  source: SchemaSource,
  warnings: Warnings,
): ObjectShape | undefined => {
  if (normalized.cyclic === true) {
    warnings.add(
      `${label}: ${source} schema is cyclic and cannot be expanded into named parameters; the source is omitted.`,
    );
    return undefined;
  }
  const object = normalized.root ?? normalized.schema;
  if (!isPlainObject(object)) {
    warnings.add(
      `${label}: ${source} schema is not an object with properties; the source is omitted.`,
    );
    return undefined;
  }
  if (object["$ref"] !== undefined && normalized.root === undefined) {
    warnings.add(
      `${label}: ${source} schema is a $ref that could not be resolved; the source is omitted.`,
    );
    return undefined;
  }
  const properties = object["properties"];
  if (!isPlainObject(properties)) {
    warnings.add(
      `${label}: ${source} schema is not an object with properties; the source is omitted.`,
    );
    return undefined;
  }
  const required = Array.isArray(object["required"])
    ? object["required"].filter((entry): entry is string => typeof entry === "string")
    : [];
  return { properties, required };
};

/** 构造单条 OpenAPI ParameterObject，保留属性级 description 与布尔 JSON Schema。 */
const parameterFrom = (
  name: string,
  location: ParameterObject["in"],
  schemaValue: unknown,
  required: boolean,
  fallback: JsonSchema = {},
): ParameterObject => {
  const schema =
    isPlainObject(schemaValue) || typeof schemaValue === "boolean"
      ? (schemaValue as JsonSchema)
      : fallback;
  const description =
    isPlainObject(schema) && typeof schema["description"] === "string"
      ? schema["description"]
      : undefined;
  return {
    name,
    in: location,
    ...(required ? { required: true } : {}),
    ...(description === undefined ? {} : { description }),
    schema,
  };
};

const inputSchemaKeys = (source: RouteInfo["jsonSchema"]): readonly SchemaSource[] =>
  source === undefined ? [] : (Object.keys(source) as SchemaSource[]);

/** 组装单条路由的全部 `path` / `query` / `header` 参数。 */
const parametersFor = (
  route: RouteInfo,
  operationId: string,
  store: SchemaStore,
  warnings: Warnings,
): readonly ParameterObject[] => {
  const label = labelOf(route);
  const missing = new Set(route.jsonSchemaMissing ?? []);
  const parameters: ParameterObject[] = [];

  let paramsShape: ObjectShape | undefined;
  if (route.jsonSchema?.params !== undefined) {
    paramsShape = objectShape(
      normalizeSchema(route.jsonSchema.params, {
        store,
        warnings,
        fallbackName: `${operationId}Params`,
        componentize: false,
      }),
      label,
      "params",
      warnings,
    );
  } else if (missing.has("params")) {
    warnings.add(
      `${label}: params is declared but its validator did not provide JSON Schema; path parameters fall back to string.`,
    );
  }

  for (const name of pathParamNames(route.path)) {
    const property = paramsShape?.properties[name];
    parameters.push(parameterFrom(name, "path", property, true, { type: "string" }));
  }

  if (route.jsonSchema?.query !== undefined) {
    const queryShape = objectShape(
      normalizeSchema(route.jsonSchema.query, {
        store,
        warnings,
        fallbackName: `${operationId}Query`,
        componentize: false,
      }),
      label,
      "query",
      warnings,
    );
    if (queryShape !== undefined) {
      for (const [name, property] of Object.entries(queryShape.properties)) {
        parameters.push(parameterFrom(name, "query", property, queryShape.required.includes(name)));
      }
    }
  } else if (missing.has("query")) {
    warnings.add(
      `${label}: query is declared but its validator did not provide JSON Schema; query parameters are omitted.`,
    );
  }

  if (route.jsonSchema?.headers !== undefined) {
    const headerShape = objectShape(
      normalizeSchema(route.jsonSchema.headers, {
        store,
        warnings,
        fallbackName: `${operationId}Headers`,
        componentize: false,
      }),
      label,
      "headers",
      warnings,
    );
    if (headerShape !== undefined) {
      for (const [name, property] of Object.entries(headerShape.properties)) {
        if (RESERVED_HEADERS.has(name.toLowerCase())) {
          warnings.add(
            `${label}: header "${name}" is ignored by OpenAPI header parameters and was skipped.`,
          );
          continue;
        }
        parameters.push(
          parameterFrom(name, "header", property, headerShape.required.includes(name)),
        );
      }
    }
  } else if (missing.has("headers")) {
    warnings.add(
      `${label}: headers is declared but its validator did not provide JSON Schema; header parameters are omitted.`,
    );
  }

  return parameters;
};

/** 预留的 `RouteInfo.bodyKind` 到标准媒体类型的映射表。 */
const BODY_KIND_MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  json: "application/json",
  multipart: "multipart/form-data",
  form: "application/x-www-form-urlencoded",
  text: "text/plain",
  bytes: "application/octet-stream",
  binary: "application/octet-stream",
});

/** 判断 JSON Schema 节点（含数组项、组合分支或组件引用）是否表示二进制/文件上传字段。 */
const isBinaryUploadSchema = (value: unknown, store: SchemaStore, seen: Set<string>): boolean => {
  if (!isPlainObject(value)) return false;
  const ref = value["$ref"];
  if (typeof ref === "string") {
    const name = componentNameOf(ref);
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      return isBinaryUploadSchema(store.get(name), store, seen);
    }
  }
  if (value["format"] === "binary" || value["contentEncoding"] === "binary") return true;
  if (typeof value["contentMediaType"] === "string" && value["contentMediaType"].trim() !== "") {
    return true;
  }
  if (value["type"] === "array" && isBinaryUploadSchema(value["items"], store, seen)) return true;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = value[key];
    if (
      Array.isArray(branches) &&
      branches.some((branch) => isBinaryUploadSchema(branch, store, seen))
    ) {
      return true;
    }
  }
  return false;
};

/**
 * 推导请求体的媒体类型，优先级：
 * 1. `@ApiDoc({ bodyContentType })` 显式声明；
 * 2. 路由元数据中的 `bodyContentType` / `bodyKind` / `limits`；
 * 3. JSON Schema 2020-12 / OpenAPI 3.1 提示（根 `contentMediaType`、根二进制 Schema、含文件字段的对象 Schema）；
 * 4. 缺省回退为 `application/json`。
 */
const resolveBodyContentType = (
  route: RouteInfo,
  doc: ApiDocMeta,
  normalized: NormalizedSchema | undefined,
  store: SchemaStore,
): string => {
  if (doc.bodyContentType !== undefined) return doc.bodyContentType;

  const routeRecord = route as unknown as Readonly<Record<string, unknown>>;
  if (
    typeof routeRecord["bodyContentType"] === "string" &&
    routeRecord["bodyContentType"].trim() !== ""
  ) {
    return routeRecord["bodyContentType"].trim();
  }
  if (typeof routeRecord["bodyKind"] === "string") {
    const mapped = BODY_KIND_MEDIA_TYPES[routeRecord["bodyKind"].trim().toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  if (routeRecord["limits"] !== undefined) {
    return "multipart/form-data";
  }

  const root = normalized?.root ?? normalized?.schema;
  if (isPlainObject(root)) {
    const rootMedia = root["contentMediaType"];
    if (typeof rootMedia === "string" && rootMedia.trim() !== "") {
      return rootMedia.trim();
    }
    if (
      root["type"] === "string" &&
      (root["format"] === "binary" || root["contentEncoding"] === "binary")
    ) {
      return "application/octet-stream";
    }
    if (isPlainObject(root["properties"])) {
      for (const prop of Object.values(root["properties"])) {
        if (isBinaryUploadSchema(prop, store, new Set())) {
          return "multipart/form-data";
        }
      }
    }
  }

  return "application/json";
};

/** 组装 `requestBody`；按路由与 Schema 推导媒体类型，验证器无 JSON Schema 时降级为宽松说明。 */
const requestBodyFor = (
  route: RouteInfo,
  doc: ApiDocMeta,
  operationId: string,
  store: SchemaStore,
  warnings: Warnings,
): RequestBodyObject | undefined => {
  const label = labelOf(route);
  const body = route.jsonSchema?.body;
  if (body !== undefined) {
    const normalized = normalizeSchema(body, {
      store,
      warnings,
      fallbackName: `${operationId}Body`,
      componentize: true,
    });
    const contentType = resolveBodyContentType(route, doc, normalized, store);
    return {
      required: true,
      content: { [contentType]: { schema: normalized.schema } },
    };
  }
  if ((route.jsonSchemaMissing ?? []).includes("body")) {
    warnings.add(
      `${label}: body is declared but its validator did not provide JSON Schema; the body is documented as permissive.`,
    );
    const contentType = resolveBodyContentType(route, doc, undefined, store);
    return {
      required: true,
      content: {
        [contentType]: {
          schema: permissive(
            "a body schema is declared at runtime, but its validator did not provide JSON Schema.",
          ),
        },
      },
    };
  }
  return undefined;
};

/** 校验单条 `@ApiResponse` 状态码并生成 `ResponseObject`（1xx / 204 / 304 禁止声明响应体 Schema）。 */
const responseForStatus = (
  status: number,
  meta: {
    readonly description?: string;
    readonly schema?: HttpSchema | JsonSchema;
    readonly contentType?: string;
  },
  operationId: string,
  store: SchemaStore,
  warnings: Warnings,
  label: string,
): ResponseObject => {
  if ((status < 200 || status === 204 || status === 304) && meta.schema !== undefined) {
    throw new OpenApiDefinitionError(
      `${label}: @ApiResponse(${status}) cannot declare a response schema.`,
    );
  }

  const description = meta.description ?? statusText(status);
  if (meta.schema === undefined) return { description };

  const converted = responseJsonSchema(meta.schema, `${label} response ${status}`, warnings);
  const normalized = normalizeSchema(converted, {
    store,
    warnings,
    fallbackName: `${operationId}Response${status}`,
    componentize: true,
  });
  const contentType = meta.contentType ?? "application/json";
  return {
    description,
    content: { [contentType]: { schema: normalized.schema } },
  };
};

/** 组装默认成功响应、校验失败 400 响应、鉴权 401/403 响应、路由自带 response schema 及显式 `@ApiResponse` 声明，并按状态码升序排列。 */
const responsesFor = (
  route: RouteInfo,
  operationId: string,
  store: SchemaStore,
  warnings: Warnings,
  autoAuth: ReturnType<typeof authRouteFor>,
): { readonly responses: Readonly<Record<string, ResponseObject>>; readonly sse: boolean } => {
  const label = labelOf(route);
  const responses: Record<string, ResponseObject> = {};
  const sse = route.sse;
  const successStatus = sse ? 200 : (route.status ?? defaultStatusFor(route.method));

  if (sse) {
    responses["200"] = {
      description: "Server-sent events",
      content: { "text/event-stream": { schema: { type: "string" } } },
    };
  } else {
    responses[String(successStatus)] = { description: statusText(successStatus) };
  }

  // Optional `RouteInfo.response` populated by `@sunxjs/http` (single schema or status map).
  const routeResponse = (route as unknown as Readonly<Record<string, unknown>>)["response"];
  if (routeResponse !== undefined) {
    if (hasStandardJsonSchema(routeResponse) || hasAdapterJsonSchema(routeResponse)) {
      if (!sse && successStatus >= 200 && successStatus !== 204 && successStatus !== 304) {
        responses[String(successStatus)] = responseForStatus(
          successStatus,
          { schema: routeResponse as HttpSchema },
          operationId,
          store,
          warnings,
          label,
        );
      }
    } else if (isPlainObject(routeResponse)) {
      for (const [rawStatus, schema] of Object.entries(routeResponse)) {
        if (!HTTP_STATUS_KEY.test(rawStatus) || schema === undefined) continue;
        const status = Number(rawStatus);
        responses[rawStatus] = responseForStatus(
          status,
          { schema: schema as HttpSchema | JsonSchema },
          operationId,
          store,
          warnings,
          label,
        );
      }
    }
  }

  const validates =
    inputSchemaKeys(route.jsonSchema).length > 0 || (route.jsonSchemaMissing?.length ?? 0) > 0;
  if (validates) {
    store.add(VALIDATION_ERROR, VALIDATION_ERROR_SCHEMA);
    responses["400"] = {
      description: "A declared schema rejected the request",
      content: { "application/json": { schema: refTo(VALIDATION_ERROR) } },
    };
  }

  if (autoAuth !== undefined && !autoAuth.public) {
    responses["401"] ??= { description: "Unauthorized" };
    responses["403"] ??= { description: "Forbidden" };
  }

  for (const [rawStatus, meta] of Object.entries(apiResponsesFor(route))) {
    if (!HTTP_STATUS_KEY.test(rawStatus)) {
      throw new OpenApiDefinitionError(
        `${label}: @ApiResponse status "${rawStatus}" is not an integer between 100 and 599.`,
      );
    }
    const status = Number(rawStatus);
    responses[rawStatus] = responseForStatus(status, meta, operationId, store, warnings, label);
  }

  return {
    sse,
    responses: Object.fromEntries(
      Object.entries(responses).sort(([left], [right]) => Number(left) - Number(right)),
    ),
  };
};

/** 从单条 `RouteInfo` 构造 OpenAPI `OperationObject`，并分配全局唯一的 `operationId`。 */
export const buildOperation = (
  route: RouteInfo,
  store: SchemaStore,
  warnings: Warnings,
  usedOperationIds: Set<string>,
  securitySchemes?: Readonly<Record<string, unknown>>,
): OperationObject => {
  const label = labelOf(route);
  const baseId = `${route.controller}_${route.handler}`;
  let operationId = baseId;
  let suffix = 2;
  while (usedOperationIds.has(operationId)) {
    operationId = `${baseId}_${suffix}`;
    suffix += 1;
  }
  if (operationId !== baseId) {
    warnings.add(`${label}: duplicate operationId "${baseId}"; using "${operationId}".`);
  }
  usedOperationIds.add(operationId);

  const doc = apiDocFor(route);
  const tags = doc.tags ?? [tagOf(route)];
  const parameters = parametersFor(route, operationId, store, warnings);
  const requestBody = requestBodyFor(route, doc, operationId, store, warnings);
  const autoAuth = authRouteFor(route);
  const { responses, sse } = responsesFor(route, operationId, store, warnings, autoAuth);
  const security = securityFor(route, securitySchemes);

  return {
    operationId,
    ...(tags.length === 0 ? {} : { tags }),
    ...(doc.summary === undefined ? {} : { summary: doc.summary }),
    ...(doc.description === undefined ? {} : { description: doc.description }),
    ...(doc.deprecated === true ? { deprecated: true } : {}),
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(requestBody === undefined ? {} : { requestBody }),
    responses,
    ...(security === undefined ? {} : { security }),
    ...(sse ? { "x-sse": true as const } : {}),
  };
};
