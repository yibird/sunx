import type { RouteInfo, SchemaSource } from "@sunxjs/http";
import type { JsonSchema, ParameterObject } from "../types.ts";
import { isPlainObject } from "./refs.ts";
import { normalizeSchema, type NormalizedSchema, type SchemaStore } from "./schemas.ts";
import type { Warnings } from "./warnings.ts";
import { labelOf, pathParamNames } from "./paths.ts";

/** OpenAPI 规范明文规定在 `in: "header"` 参数中忽略的保留请求头（小写比较）。 */
const RESERVED_HEADERS = new Set(["accept", "content-type", "authorization"]);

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

export const inputSchemaKeys = (source: RouteInfo["jsonSchema"]): readonly SchemaSource[] =>
  source === undefined ? [] : (Object.keys(source) as SchemaSource[]);

/** 组装单条路由的全部 `path` / `query` / `header` 参数。 */
export const parametersFor = (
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
