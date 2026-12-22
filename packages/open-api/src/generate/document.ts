import type { RouteInfo } from "@sunxjs/http";
import { OpenApiDefinitionError } from "../errors.ts";
import { API_SECURITY_CLASS, API_SECURITY_METHOD, authRouteFor, isHidden } from "../metadata.ts";
import { resolveControllers } from "../options/controllers.ts";
import { resolveDocumentInfo } from "../options/resolve.ts";
import type { ResolvedDocumentInfo } from "../options/types.ts";
import {
  METHOD_KEYS,
  OPERATION_ORDER,
  type DocumentFragment,
  type GeneratedDocument,
  type JsonSchema,
  type OpenApiDocument,
  type OperationKey,
  type OperationObject,
  type PathItemObject,
  type SecurityRequirement,
  type SecuritySchemeObject,
  type TagObject,
} from "../types.ts";
import { buildOperation } from "./operations.ts";
import { canonicalPathTemplate, pathTemplate } from "./paths.ts";
import { danglingRefs, reachableComponents } from "./refs.ts";
import { SchemaStore } from "./schemas.ts";
import { Warnings } from "./warnings.ts";
import type {
  GenerateDocumentOptions,
  XTagGroups,
  BaseDocument,
  ContributionState,
} from "./contracts.ts";
import { collectRouteInfos } from "./routes.ts";
import {
  resolveContributionsSync,
  resolveContributionsAsync,
  mergeContributions,
  inspectContributedOperations,
} from "./contributors.ts";
import { buildTagGroups } from "./tags.ts";

const methodOrder = (route: RouteInfo): number => {
  const key = METHOD_KEYS[route.method];
  return key === undefined ? OPERATION_ORDER.length : OPERATION_ORDER.indexOf(key);
};

/**
 * 将可见路由预计算路径模板后排序并构建基础 `paths` 与 `SchemaStore`；
 * 同时校验 OpenAPI 3.1/3.2 禁止的等价路径模板层级冲突（如 `GET /users/{id}` 与 `POST /users/{userId}`）。
 */
const createBase = (
  routes: readonly RouteInfo[],
  securitySchemes?: Readonly<Record<string, SecuritySchemeObject>>,
): BaseDocument => {
  const warnings = new Warnings();
  const store = new SchemaStore(warnings);
  const paths: Record<string, PathItemObject> = {};
  const templateByCanonical = new Map<string, string>();
  const operations: OperationObject[] = [];
  const usedOperationIds = new Set<string>();
  let autoBearerNeeded = false;

  // 预先计算每条可见路由的 pathTemplate 与方法排序权重，避免排序比较器重复切分与拼接路径
  const visible = routes
    .filter((entry) => !isHidden(entry))
    .map((route) => ({
      route,
      template: pathTemplate(route.path),
      method: METHOD_KEYS[route.method],
      order: methodOrder(route),
    }))
    .sort((left, right) => {
      if (left.template !== right.template) return left.template < right.template ? -1 : 1;
      return left.order - right.order;
    });

  for (const { route, template, method } of visible) {
    if (method === undefined) continue;

    const canonical = canonicalPathTemplate(template);
    const existingTemplate = templateByCanonical.get(canonical);
    if (existingTemplate !== undefined && existingTemplate !== template) {
      throw new OpenApiDefinitionError(
        `Path template collision: "${existingTemplate}" and "${template}" have identical OpenAPI path hierarchy "${canonical}".`,
      );
    }
    templateByCanonical.set(canonical, template);

    const item = paths[template] ?? (paths[template] = {});
    if (item[method] !== undefined) {
      throw new OpenApiDefinitionError(
        `Route collision: ${route.method} ${template} appears more than once.`,
      );
    }
    const operation = buildOperation(route, store, warnings, usedOperationIds, securitySchemes);
    if (
      (!securitySchemes || Object.keys(securitySchemes).length === 0) &&
      !route.metadata.has(API_SECURITY_METHOD) &&
      !route.metadata.has(API_SECURITY_CLASS) &&
      authRouteFor(route)?.public === false
    ) {
      autoBearerNeeded = true;
    }
    item[method] = operation;
    operations.push(operation);
  }

  return { paths, operations, store, warnings, usedOperationIds, autoBearerNeeded };
};

/** 校验文档级或操作级 `security` 引用的每个方案名均已在 `securitySchemes` 中定义。 */
const validateSecurityRefs = (
  requirements: readonly SecurityRequirement[] | undefined,
  schemes: Readonly<Record<string, SecuritySchemeObject>>,
  label: string,
): void => {
  if (requirements === undefined) return;
  for (const requirement of requirements) {
    for (const name of Object.keys(requirement)) {
      if (!Object.hasOwn(schemes, name)) {
        throw new OpenApiDefinitionError(
          `${label} references security scheme "${name}", which is not defined in securitySchemes.`,
        );
      }
    }
  }
};

const sortRecord = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
  Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

const sortPathItem = (item: Readonly<Record<string, unknown>>): PathItemObject => {
  const output: Record<string, unknown> = {};
  for (const method of OPERATION_ORDER) {
    if (Object.hasOwn(item, method)) output[method] = item[method];
  }
  const extras = Object.keys(item)
    .filter((key) => !(OPERATION_ORDER as readonly string[]).includes(key as OperationKey))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const key of extras) output[key] = item[key];
  return output as PathItemObject;
};

const sortPaths = (
  paths: Readonly<Record<string, PathItemObject>>,
): Record<string, PathItemObject> =>
  Object.fromEntries(
    Object.entries(paths)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([path, item]) => [path, sortPathItem(item as unknown as Record<string, unknown>)]),
  );

const PATH_ITEM_METADATA = new Set(["$ref", "summary", "description", "servers", "parameters"]);

const hasOperations = (paths: Readonly<Record<string, PathItemObject>>): boolean =>
  Object.values(paths).some((item) =>
    Object.keys(item).some((key) => !PATH_ITEM_METADATA.has(key)),
  );

/** 组装最终确定性排序后的 `OpenApiDocument`。 */
const assembleDocument = (
  info: ResolvedDocumentInfo,
  paths: Record<string, PathItemObject>,
  tags: readonly TagObject[],
  xTagGroups: XTagGroups | undefined,
  schemas: Record<string, JsonSchema>,
  securitySchemes: Record<string, SecuritySchemeObject>,
): OpenApiDocument => ({
  openapi: info.specVersion,
  info: {
    title: info.title,
    version: info.version,
    ...(info.description === undefined ? {} : { description: info.description }),
  },
  ...(info.servers === undefined || info.servers.length === 0 ? {} : { servers: info.servers }),
  tags,
  ...(xTagGroups === undefined ? {} : { "x-tagGroups": xTagGroups }),
  ...(info.security === undefined ? {} : { security: info.security }),
  paths,
  components: {
    schemas,
    ...(Object.keys(securitySchemes).length === 0 ? {} : { securitySchemes }),
  },
});

/** 完成贡献片段合并、安全引用校验、标签分组、不可达组件裁剪与悬空 `$ref` 诊断。 */
const finalize = (
  base: BaseDocument,
  info: ResolvedDocumentInfo,
  fragments: readonly DocumentFragment[],
): GeneratedDocument => {
  const warnings = base.warnings;
  const generatedSchemas = base.store.snapshot();
  const configuredSchemes = info.securitySchemes ?? {};

  const contributions: ContributionState = {
    paths: {},
    schemas: {},
    tags: new Map<string, TagObject>(),
    securitySchemes: {},
  };
  mergeContributions(
    contributions,
    fragments,
    base.paths,
    generatedSchemas,
    configuredSchemes,
    warnings,
  );

  const contributedOps = inspectContributedOperations(
    contributions.paths,
    base.usedOperationIds,
    warnings,
  );

  const finalPaths = sortPaths({ ...base.paths, ...contributions.paths });
  const mergedSchemes: Record<string, SecuritySchemeObject> = {
    ...configuredSchemes,
    ...contributions.securitySchemes,
  };
  if (base.autoBearerNeeded && Object.keys(mergedSchemes).length === 0) {
    mergedSchemes["bearerAuth"] = Object.freeze({ type: "http", scheme: "bearer" });
  }
  const allSchemes = sortRecord(mergedSchemes);

  validateSecurityRefs(info.security, allSchemes, "Document security");
  for (const operation of base.operations) {
    validateSecurityRefs(operation.security, allSchemes, `Operation "${operation.operationId}"`);
  }
  for (const operation of contributedOps) {
    validateSecurityRefs(operation.security, allSchemes, operation.label);
  }

  const { tags, xTagGroups } = buildTagGroups(
    base.operations,
    contributedOps,
    contributions.tags,
    info.tagGroups,
    info.specVersion,
    warnings,
  );

  const allSchemasWithContributions = { ...generatedSchemas, ...contributions.schemas };
  // 以最终 paths 和所有保留的外部贡献 Schema 为种子计算可达性，避免外部 Schema 引用的生成模型被误裁
  const reachable = reachableComponents(
    { paths: finalPaths, components: { schemas: allSchemasWithContributions } },
    allSchemasWithContributions,
    Object.keys(contributions.schemas),
  );
  base.store.pruneUnreachable(reachable);

  const finalSchemas = sortRecord({ ...base.store.snapshot(), ...contributions.schemas });
  const document = assembleDocument(info, finalPaths, tags, xTagGroups, finalSchemas, allSchemes);

  if (!hasOperations(finalPaths)) {
    warnings.add(
      "OpenAPI document has no operations; every route is hidden or the controller list is empty.",
    );
  }

  const dangling = danglingRefs(document);
  if (dangling.length > 0) {
    warnings.add(`Unresolved $ref(s) in the generated document: ${dangling.join(", ")}`);
  }

  return {
    document,
    warnings: Object.freeze([...warnings.items]),
  };
};

/**
 * 路由 → OpenAPI 文档的同步入口。外部贡献者必须是同步的；
 * 含异步贡献者时使用 generateDocumentFromRoutesAsync 或 generateDocumentAsync。
 */
export const generateDocumentFromRoutes = (
  routes: readonly RouteInfo[],
  info: ResolvedDocumentInfo,
): GeneratedDocument => {
  const base = createBase(routes, info.securitySchemes);
  return finalize(base, info, resolveContributionsSync(info.contribute, base.warnings));
};

/** 路由 → OpenAPI 文档的异步入口；按顺序等待每个贡献者。 */
export const generateDocumentFromRoutesAsync = async (
  routes: readonly RouteInfo[],
  info: ResolvedDocumentInfo,
): Promise<GeneratedDocument> => {
  const base = createBase(routes, info.securitySchemes);
  return finalize(base, info, await resolveContributionsAsync(info.contribute, base.warnings));
};

/** 公开的无容器同步生成入口；同时支持 `controllers`（含裸类）、`modules`、`recursive` 与 `prefix`。 */
export const generateDocument = (options: GenerateDocumentOptions): GeneratedDocument => {
  const info = resolveDocumentInfo(options);
  const controllers = resolveControllers(options.controllers, options.modules, options.recursive);
  return generateDocumentFromRoutes(collectRouteInfos(controllers, options.prefix), info);
};

/** 公开的无容器异步生成入口；支持 `controllers`、`modules`、`recursive`、`prefix` 与异步 `DocumentSource`。 */
export const generateDocumentAsync = async (
  options: GenerateDocumentOptions,
): Promise<GeneratedDocument> => {
  const info = resolveDocumentInfo(options);
  const controllers = resolveControllers(options.controllers, options.modules, options.recursive);
  return generateDocumentFromRoutesAsync(collectRouteInfos(controllers, options.prefix), info);
};
