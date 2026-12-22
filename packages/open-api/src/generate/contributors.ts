import { OpenApiDefinitionError } from "../errors.ts";
import {
  OPERATION_ORDER,
  type DocumentContributor,
  type DocumentFragment,
  type DocumentSource,
  type JsonSchema,
  type PathItemObject,
  type SecurityRequirement,
  type SecuritySchemeObject,
  type TagObject,
} from "../types.ts";
import { canonicalPathTemplate } from "./paths.ts";
import { isPlainObject } from "./refs.ts";
import { isComponentName, titledAs } from "./schemas.ts";
import { Warnings } from "./warnings.ts";
import type { ContributionState, ContributedOperationInfo } from "./contracts.ts";
import { isThenable } from "./routes.ts";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isSource = (value: DocumentContributor): value is DocumentSource =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { contribute?: unknown }).contribute === "function";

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
export const resolveContributionsSync = (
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
export const resolveContributionsAsync = async (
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
export const mergeContributions = (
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
export const inspectContributedOperations = (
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
