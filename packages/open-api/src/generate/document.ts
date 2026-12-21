import type { ModuleInput } from "@sunxjs/core";
import { HttpDefinitionError, type RouteInfo } from "@sunxjs/http";
import { OpenApiDefinitionError } from "../errors.ts";
import {
  API_SECURITY_CLASS,
  API_SECURITY_METHOD,
  authRouteFor,
  isHidden,
  isOpenApiDocsRoute,
} from "../metadata.ts";
import {
  joinRoutePrefix,
  normalizeRoutePrefix,
  resolveControllers,
  resolveDocumentInfo,
  type OpenApiControllerEntry,
  type OpenApiControllerInput,
  type ResolvedDocumentInfo,
} from "../options.ts";
import {
  METHOD_KEYS,
  OPERATION_ORDER,
  type DocumentContributor,
  type DocumentFragment,
  type DocumentInfo,
  type DocumentSource,
  type GeneratedDocument,
  type JsonSchema,
  type OpenApiDocument,
  type OperationKey,
  type OperationObject,
  type PathItemObject,
  type SecurityRequirement,
  type SecuritySchemeObject,
  type SpecVersion,
  type TagGroup,
  type TagObject,
} from "../types.ts";
import { buildOperation, canonicalPathTemplate, pathTemplate } from "./operations.ts";
import { danglingRefs, isPlainObject, reachableComponents } from "./refs.ts";
import { isComponentName, SchemaStore, titledAs } from "./schemas.ts";
import { Warnings } from "./warnings.ts";

/** 无容器文档生成入口配置；支持显式 `controllers`（含裸类）、`modules` 自动扫描与 `prefix` 前缀。 */
export interface GenerateDocumentOptions extends DocumentInfo {
  /** 显式 Controller 列表（支持类 token 或完整条目）。 */
  readonly controllers?: readonly OpenApiControllerInput[];
  /** 扫描这些模块（默认递归遍历 `imports`）中的 `@Controller` class Provider。 */
  readonly modules?: readonly ModuleInput[];
  /** 扫描 `modules` 时是否递归遍历嵌套 `imports`；默认 `true`。 */
  readonly recursive?: boolean;
  /** 可选全局路由前缀（如 `"/api/v1"`），与 `HttpModuleOptions.prefix` 对齐。 */
  readonly prefix?: string;
}

type XTagGroups = NonNullable<OpenApiDocument["x-tagGroups"]>;

interface BaseDocument {
  readonly paths: Record<string, PathItemObject>;
  readonly operations: OperationObject[];
  readonly store: SchemaStore;
  readonly warnings: Warnings;
  readonly usedOperationIds: Set<string>;
  readonly autoBearerNeeded: boolean;
}

interface ContributionState {
  readonly paths: Record<string, PathItemObject>;
  readonly schemas: Record<string, JsonSchema>;
  readonly tags: Map<string, TagObject>;
  readonly securitySchemes: Record<string, SecuritySchemeObject>;
}

interface ContributedOperationInfo {
  readonly label: string;
  readonly tags: readonly string[];
  readonly security: readonly SecurityRequirement[] | undefined;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof (value as { then?: unknown }).then === "function";

const isSource = (value: DocumentContributor): value is DocumentSource =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { contribute?: unknown }).contribute === "function";

/** 提取模块可读名称，兼容普通模块对象、`@Module` 类与 `DynamicModule`。 */
const moduleLabelOf = (input: ModuleInput | undefined): string => {
  if (typeof input === "function") return input.name || "<anonymous>";
  if (input && typeof input === "object") {
    const own = (input as { readonly name?: unknown }).name;
    if (typeof own === "string" && own.length > 0) return own;
    const base = (input as { readonly module?: unknown }).module;
    if (base !== undefined) return moduleLabelOf(base as ModuleInput);
  }
  return "<anonymous>";
};

const DESCRIBE_CONTROLLER_METADATA = Symbol.for("sunx:http:describe-controller");

/** 通过 `@sunxjs/http` 内部符号只读读取 Controller 路由表，不执行构造函数且无需公开 `describeController`。 */
export const readControllerRoutes = (
  controller: unknown,
  moduleName?: string,
): readonly RouteInfo[] => {
  if (typeof controller !== "function" || typeof controller.prototype !== "object") {
    throw new HttpDefinitionError(
      `Expected a controller class or defineController() result; "${String(controller)}" is not a controller.`,
    );
  }
  const describe = (controller as unknown as Record<symbol, unknown>)[DESCRIBE_CONTROLLER_METADATA];
  if (typeof describe !== "function") {
    const name = controller.name || "<anonymous>";
    throw new HttpDefinitionError(
      `"${name}" is registered as a controller but is not decorated with @Controller or created via defineController().`,
    );
  }
  return (describe as (this: Function, moduleName?: string) => readonly RouteInfo[]).call(
    controller,
    moduleName,
  );
};

/**
 * 读取全部 Controller 的路由描述，并在进入文档生成前拒绝完全重复或等价模板冲突的 `method + path`
 * （如 `GET /users/:id` 与 `GET /users/:userId`）。自动跳过 OpenAPI 内置文档路由；
 * 传入 `prefix` 时按 `@sunxjs/http` 相同语义为路径补齐前缀。不实例化 Controller，不要求模块在应用图中。
 */
export const collectRouteInfos = (
  controllers: readonly OpenApiControllerEntry[],
  prefix?: string,
): readonly RouteInfo[] => {
  if (!Array.isArray(controllers)) {
    throw new OpenApiDefinitionError("controllers must be an array.");
  }
  const normalizedPrefix = normalizeRoutePrefix(prefix);
  const routes: RouteInfo[] = [];
  const seen = new Map<string, RouteInfo>();
  const seenCanonical = new Map<string, RouteInfo>();

  for (const entry of controllers) {
    const moduleName = moduleLabelOf(entry.module);
    for (const rawRoute of readControllerRoutes(entry.controller, moduleName)) {
      if (isOpenApiDocsRoute(rawRoute)) continue;
      const route: RouteInfo =
        normalizedPrefix === undefined
          ? rawRoute
          : Object.freeze({
              ...rawRoute,
              path: joinRoutePrefix(normalizedPrefix, rawRoute.path),
            });
      const key = `${route.method} ${route.path}`;
      const existing = seen.get(key);
      if (existing !== undefined) {
        throw new OpenApiDefinitionError(
          `Route collision: ${key} is declared by ${existing.controller}.${existing.handler} ` +
            `and ${route.controller}.${route.handler}.`,
        );
      }

      const canonical = `${route.method} ${canonicalPathTemplate(pathTemplate(route.path))}`;
      const existingCanonical = seenCanonical.get(canonical);
      if (existingCanonical !== undefined) {
        throw new OpenApiDefinitionError(
          `Route collision: ${route.method} ${route.path} conflicts with equivalent templated route ` +
            `${existingCanonical.method} ${existingCanonical.path} (${existingCanonical.controller}.${existingCanonical.handler} ` +
            `and ${route.controller}.${route.handler}).`,
        );
      }

      seen.set(key, route);
      seenCanonical.set(canonical, route);
      routes.push(route);
    }
  }

  return Object.freeze(routes);
};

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

const asFragment = (
  value: unknown,
  index: number,
  warnings: Warnings,
): DocumentFragment | undefined => {
  if (!isPlainObject(value)) {
    warnings.add(
      `A document contributor (#${index + 1}) did not return an object and was skipped.`,
    );
    return undefined;
  }
  return value as DocumentFragment;
};

/** 同步执行全部外部贡献者；若遇到返回 Promise 的贡献者，提示调用方改用异步入口。 */
const resolveContributionsSync = (
  contributors: readonly DocumentContributor[],
  warnings: Warnings,
): readonly DocumentFragment[] => {
  const fragments: DocumentFragment[] = [];
  for (const [index, contributor] of contributors.entries()) {
    let value: unknown;
    try {
      value = isSource(contributor)
        ? contributor.contribute()
        : typeof contributor === "function"
          ? contributor()
          : contributor;
    } catch (error) {
      warnings.add(
        `A document contributor (#${index + 1}) threw and was skipped: ${errorMessage(error)}`,
      );
      continue;
    }
    if (isThenable(value)) {
      throw new OpenApiDefinitionError(
        `contribute[${index}] returned a Promise. Use generateDocumentAsync() for ` +
          "standalone generation; OpenApiModule.forRoot() detects contributors and " +
          "uses an asynchronous Explorer.",
      );
    }
    const fragment = asFragment(value, index, warnings);
    if (fragment !== undefined) fragments.push(fragment);
  }
  return fragments;
};

/** 顺序等待全部外部贡献者，保持输出合并顺序确定。 */
const resolveContributionsAsync = async (
  contributors: readonly DocumentContributor[],
  warnings: Warnings,
): Promise<readonly DocumentFragment[]> => {
  const fragments: DocumentFragment[] = [];
  for (const [index, contributor] of contributors.entries()) {
    let value: unknown;
    try {
      value = isSource(contributor)
        ? await contributor.contribute()
        : typeof contributor === "function"
          ? await contributor()
          : contributor;
    } catch (error) {
      warnings.add(
        `A document contributor (#${index + 1}) threw and was skipped: ${errorMessage(error)}`,
      );
      continue;
    }
    const fragment = asFragment(value, index, warnings);
    if (fragment !== undefined) fragments.push(fragment);
  }
  return fragments;
};

const mergeTag = (tags: Map<string, TagObject>, tag: TagObject): void => {
  const existing = tags.get(tag.name);
  if (existing === undefined) {
    tags.set(tag.name, Object.freeze({ ...tag }));
    return;
  }
  const description = existing.description ?? tag.description;
  const parent = existing.parent ?? tag.parent;
  tags.set(
    tag.name,
    Object.freeze({
      name: tag.name,
      ...(description === undefined ? {} : { description }),
      ...(parent === undefined ? {} : { parent }),
    }),
  );
};

/**
 * 合并全部外部文档片段；声明的路由、生成的 Schema 与显式配置的安全方案始终优先，
 * 冲突与畸形片段隔离为 warning，不阻断整体生成。
 */
const mergeContributions = (
  state: ContributionState,
  fragments: readonly DocumentFragment[],
  generatedPaths: Readonly<Record<string, PathItemObject>>,
  generatedSchemas: Readonly<Record<string, JsonSchema>>,
  configuredSchemes: Readonly<Record<string, SecuritySchemeObject>>,
  warnings: Warnings,
): void => {
  const canonicalPaths = new Map<string, string>();
  for (const path of Object.keys(generatedPaths)) {
    canonicalPaths.set(canonicalPathTemplate(path), path);
  }

  for (const fragment of fragments) {
    if (fragment.paths !== undefined) {
      if (!isPlainObject(fragment.paths)) {
        warnings.add("A contributor supplied invalid paths; they were skipped.");
      } else {
        for (const [path, item] of Object.entries(fragment.paths)) {
          if (!path.startsWith("/")) {
            warnings.add(
              `A contributor supplied a path "${path}" that does not start with "/"; it was skipped.`,
            );
            continue;
          }
          if (!isPlainObject(item)) {
            warnings.add(
              `A contributor supplied an invalid path item for "${path}"; it was skipped.`,
            );
            continue;
          }
          const canonical = canonicalPathTemplate(path);
          if (
            generatedPaths[path] !== undefined ||
            state.paths[path] !== undefined ||
            canonicalPaths.has(canonical)
          ) {
            warnings.add(
              `A contributor described "${path}", which a declared route or an earlier contributor ` +
                "already documents. The existing one was kept.",
            );
            continue;
          }
          canonicalPaths.set(canonical, path);
          state.paths[path] = item as PathItemObject;
        }
      }
    }

    if (fragment.schemas !== undefined) {
      if (!isPlainObject(fragment.schemas)) {
        warnings.add("A contributor supplied invalid schemas; they were skipped.");
      } else {
        for (const [name, schema] of Object.entries(fragment.schemas)) {
          if (!isComponentName(name) || (!isPlainObject(schema) && typeof schema !== "boolean")) {
            warnings.add(`A contributor supplied an invalid schema "${name}"; it was skipped.`);
            continue;
          }
          const titled = titledAs(name, schema as JsonSchema);
          const generated = generatedSchemas[name];
          if (generated !== undefined) {
            if (!Bun.deepEquals(generated, titled)) {
              warnings.add(`A contributor redefined schema "${name}". The generated one was kept.`);
            }
            continue;
          }
          const existing = state.schemas[name];
          if (existing !== undefined) {
            if (!Bun.deepEquals(existing, titled)) {
              warnings.add(`A contributor redefined schema "${name}". The first one was kept.`);
            }
            continue;
          }
          state.schemas[name] = titled;
        }
      }
    }

    if (fragment.tags !== undefined) {
      if (!Array.isArray(fragment.tags)) {
        warnings.add("A contributor supplied invalid tags; they were skipped.");
      } else {
        for (const tag of fragment.tags) {
          if (!isPlainObject(tag) || typeof tag["name"] !== "string" || tag["name"].trim() === "") {
            warnings.add("A contributor supplied an invalid tag; it was skipped.");
            continue;
          }
          const description =
            typeof tag["description"] === "string" ? tag["description"] : undefined;
          const parent = typeof tag["parent"] === "string" ? tag["parent"] : undefined;
          mergeTag(state.tags, {
            name: tag["name"],
            ...(description === undefined ? {} : { description }),
            ...(parent === undefined ? {} : { parent }),
          });
        }
      }
    }

    if (fragment.securitySchemes !== undefined) {
      if (!isPlainObject(fragment.securitySchemes)) {
        warnings.add("A contributor supplied invalid securitySchemes; they were skipped.");
      } else {
        for (const [name, scheme] of Object.entries(fragment.securitySchemes)) {
          if (!isPlainObject(scheme) || typeof scheme["type"] !== "string") {
            warnings.add(
              `A contributor supplied an invalid security scheme "${name}"; it was skipped.`,
            );
            continue;
          }
          if (configuredSchemes[name] !== undefined) {
            warnings.add(
              `A contributor redefined security scheme "${name}". The configured one was kept.`,
            );
            continue;
          }
          const existing = state.securitySchemes[name];
          if (existing !== undefined) {
            if (!Bun.deepEquals(existing, scheme)) {
              warnings.add(
                `A contributor redefined security scheme "${name}". The first one was kept.`,
              );
            }
            continue;
          }
          state.securitySchemes[name] = scheme as unknown as SecuritySchemeObject;
        }
      }
    }
  }
};

/**
 * 扫描外部贡献路径中的操作对象：
 * - 检查 `operationId` 唯一性（冲突时发出 warning）；
 * - 提取操作声明的 `tags` 与 `security`，参与全局标签汇总与安全引用校验。
 */
const inspectContributedOperations = (
  contributedPaths: Readonly<Record<string, PathItemObject>>,
  usedOperationIds: Set<string>,
  warnings: Warnings,
): readonly ContributedOperationInfo[] => {
  const collected: ContributedOperationInfo[] = [];
  for (const [path, item] of Object.entries(contributedPaths)) {
    for (const method of OPERATION_ORDER) {
      const rawOp = (item as Readonly<Record<string, unknown>>)[method];
      if (!isPlainObject(rawOp)) continue;

      const opId =
        typeof rawOp["operationId"] === "string" && rawOp["operationId"].trim() !== ""
          ? rawOp["operationId"]
          : undefined;
      const label =
        opId !== undefined
          ? `Operation "${opId}"`
          : `Contributed operation ${method.toUpperCase()} ${path}`;

      if (opId !== undefined) {
        if (usedOperationIds.has(opId)) {
          warnings.add(
            `A contributor reused operationId "${opId}" at ${method.toUpperCase()} ${path}.`,
          );
        } else {
          usedOperationIds.add(opId);
        }
      }

      const tags = Array.isArray(rawOp["tags"])
        ? rawOp["tags"].filter(
            (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
          )
        : [];

      let security: readonly SecurityRequirement[] | undefined;
      if (Array.isArray(rawOp["security"])) {
        const validReqs: SecurityRequirement[] = [];
        for (const req of rawOp["security"]) {
          if (isPlainObject(req)) validReqs.push(req as SecurityRequirement);
        }
        security = validReqs;
      }

      collected.push({ label, tags, security });
    }
  }
  return collected;
};

/** 收集路由、外部贡献操作、外部标签及 tagGroups 成员，按规范版本输出 3.1 `x-tagGroups` 或 3.2 `parent`。 */
const buildTagGroups = (
  operations: readonly OperationObject[],
  contributedOperations: readonly ContributedOperationInfo[],
  contributedTags: ReadonlyMap<string, TagObject>,
  groups: readonly TagGroup[],
  specVersion: SpecVersion,
  warnings: Warnings,
): { readonly tags: readonly TagObject[]; readonly xTagGroups?: XTagGroups } => {
  const names = new Set<string>();
  const parentOf = new Map<string, string>();
  const groupByName = new Map<string, TagGroup>();

  for (const operation of operations) {
    for (const tag of operation.tags ?? []) names.add(tag);
  }
  for (const operation of contributedOperations) {
    for (const tag of operation.tags) names.add(tag);
  }
  for (const name of contributedTags.keys()) names.add(name);
  for (const group of groups) {
    groupByName.set(group.name, group);
    for (const tag of group.tags) {
      names.add(tag);
      parentOf.set(tag, group.name);
    }
    if (specVersion === "3.2.0") names.add(group.name);
  }

  const tags = [...names]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((name): TagObject => {
      const contributed = contributedTags.get(name);
      const group = groupByName.get(name);
      const description =
        specVersion === "3.2.0" && group?.description !== undefined
          ? group.description
          : contributed?.description;
      const parent =
        specVersion === "3.2.0" ? (parentOf.get(name) ?? contributed?.parent) : undefined;
      return {
        name,
        ...(description === undefined ? {} : { description }),
        ...(parent === undefined ? {} : { parent }),
      };
    });

  if (specVersion === "3.1.0" && groups.length > 0) {
    const grouped = new Set(groups.flatMap((group) => group.tags));
    const loose = tags.filter((tag) => !grouped.has(tag.name));
    if (loose.length > 0) {
      warnings.add(
        `Tag(s) in no tag group, which Scalar and Redoc hide under x-tagGroups: ` +
          loose.map((tag) => tag.name).join(", "),
      );
    }
  }

  return {
    tags,
    ...(specVersion === "3.1.0" && groups.length > 0
      ? { xTagGroups: groups.map(({ name, tags: members }) => ({ name, tags: members })) }
      : {}),
  };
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
