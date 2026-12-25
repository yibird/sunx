import { isRecord } from "@sunxjs/core/internal";
import { defaultStatusFor, HttpStatusText, type HttpSchema, type RouteInfo } from "@sunxjs/http";
import { OpenApiDefinitionError } from "../errors.ts";
import { apiResponsesFor, authRouteFor, type ApiResponseMeta } from "../metadata.ts";
import type { JsonSchema, ResponseObject } from "../types.ts";
import { refTo } from "./refs.ts";
import { normalizeSchema, type SchemaStore } from "./schemas.ts";
import type { Warnings } from "./warnings.ts";
import { labelOf } from "./paths.ts";
import {
  hasStandardJsonSchema,
  hasAdapterJsonSchema,
  responseJsonSchema,
} from "./schema-adapters.ts";
import { inputSchemaKeys } from "./parameters.ts";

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

/** 合法 HTTP 状态码字符串键（严格三位 100-599，拒绝 `"200.0"`、`"0xC8"`、`" 200 "` 等隐式数字转换）。 */
const HTTP_STATUS_KEY = /^[1-5]\d\d$/;

const statusText = (status: number): string =>
  (HttpStatusText as Readonly<Record<number, string>>)[status] ??
  (status < 400 ? "Success" : "Error");

const isBodylessStatus = (status: number): boolean =>
  status < 200 || status === 204 || status === 205 || status === 304;

const responseForStatus = (
  status: number,
  meta: ApiResponseMeta,
  operationId: string,
  store: SchemaStore,
  warnings: Warnings,
  label: string,
): ResponseObject => {
  const description = meta.description ?? statusText(status);
  if (meta.schema === undefined || isBodylessStatus(status)) return { description };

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
export const responsesFor = (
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
      if (!sse) {
        responses[String(successStatus)] = responseForStatus(
          successStatus,
          { schema: routeResponse as HttpSchema },
          operationId,
          store,
          warnings,
          label,
        );
      }
    } else if (isRecord(routeResponse)) {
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
    const declared = responses["400"]?.content?.["application/json"]?.schema;
    const validation = refTo(VALIDATION_ERROR);
    const schema = declared === undefined ? validation : { anyOf: [declared, validation] };
    responses["400"] = {
      description:
        declared === undefined ? "A declared schema rejected the request" : statusText(400),
      content: { "application/json": { schema } },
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
    if (meta.schema !== undefined && isBodylessStatus(status)) {
      throw new OpenApiDefinitionError(
        `${label}: @ApiResponse(${status}) cannot declare a response schema because this status has no response body.`,
      );
    }
    responses[rawStatus] = responseForStatus(status, meta, operationId, store, warnings, label);
  }

  return {
    sse,
    responses: Object.fromEntries(
      Object.entries(responses).sort(([left], [right]) => Number(left) - Number(right)),
    ),
  };
};
