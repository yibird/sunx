import type { RouteInfo } from "@sunxjs/http";
import { apiDocFor, authRouteFor, securityFor } from "../metadata.ts";
import type { OperationObject } from "../types.ts";
import type { SchemaStore } from "./schemas.ts";
import type { Warnings } from "./warnings.ts";
import { labelOf } from "./paths.ts";
import { parametersFor } from "./parameters.ts";
import { requestBodyFor } from "./body.ts";
import { responsesFor } from "./responses.ts";

/** `UsersController` 默认推导为标签 `Users`。 */
export const tagOf = (route: RouteInfo): string => {
  const stripped = route.controller.replace(/Controller$/, "");
  return stripped === "" ? route.controller || "API" : stripped;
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
