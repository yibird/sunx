import { isRecord } from "@sunxjs/core/internal";
import type { RouteInfo } from "@sunxjs/http";
import type { ApiDocMeta } from "../metadata.ts";
import type { RequestBodyObject } from "../types.ts";
import { componentNameOf } from "./refs.ts";
import { normalizeSchema, type NormalizedSchema, type SchemaStore } from "./schemas.ts";
import type { Warnings } from "./warnings.ts";
import { labelOf } from "./paths.ts";
import { permissive } from "./schema-adapters.ts";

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
  if (!isRecord(value)) return false;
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
  if (isRecord(root)) {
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
    if (isRecord(root["properties"])) {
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
export const requestBodyFor = (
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
