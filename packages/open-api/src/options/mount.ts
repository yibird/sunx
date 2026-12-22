import { OpenApiDefinitionError } from "../errors.ts";
import type { DocsRenderer } from "../renderer.ts";
import type { DocsAuthorize } from "./types.ts";

const DEFAULT_PATH = "/docs";
const DEFAULT_JSON_PATH = "/openapi.json";

/** 规范化可选全局路由前缀；`""` 或 `"/"` 视为无前缀（返回 `undefined`）。 */
export const normalizeRoutePrefix = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new OpenApiDefinitionError("prefix must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "/") return undefined;
  if (/[*?#\s]/.test(trimmed)) {
    throw new OpenApiDefinitionError('prefix cannot contain "*", "?", "#" or whitespace.');
  }
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const collapsed = withLeading.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return collapsed === "" ? undefined : collapsed;
};

/** 合并全局路由前缀与单条路由路径，语义与 `@sunxjs/http` 的 `joinRoutePath` 一致。 */
export const joinRoutePrefix = (prefix: string | undefined, path: string): string => {
  if (prefix === undefined) return path;
  const right = path === "" || path === "/" ? "" : path.startsWith("/") ? path : `/${path}`;
  const joined = `${prefix}${right}` || "/";
  const collapsed = joined.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
};

export const normalizeBooleanOption = (
  value: unknown,
  field: string,
  fallback: boolean,
): boolean => {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new OpenApiDefinitionError(`${field} must be a boolean.`);
  }
  return value;
};

/** 规范化文档/JSON 挂载路径：折叠连续斜杠并移除尾部斜杠，与 `@sunxjs/http` 的 `joinRoutePath` 保持一致。 */
const normalizeMount = (value: string, field: string): string => {
  if (typeof value !== "string" || value === "") {
    throw new OpenApiDefinitionError(`${field} must be a non-empty string.`);
  }
  if (!value.startsWith("/")) throw new OpenApiDefinitionError(`${field} must start with "/".`);
  if (/[*?#\s]/.test(value)) {
    throw new OpenApiDefinitionError(`${field} cannot contain "*", "?", "#" or whitespace.`);
  }
  const normalized = value.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
  if (normalized === "/")
    throw new OpenApiDefinitionError(`${field} cannot be the application root "/".`);
  return normalized;
};

export const resolveMounts = (
  options: { readonly path?: string; readonly jsonPath?: string; readonly renderer?: DocsRenderer },
  renderer: DocsRenderer | undefined,
): { readonly path: string; readonly jsonPath: string } => {
  const path = normalizeMount(options.path ?? DEFAULT_PATH, "path");
  const jsonPath = normalizeMount(options.jsonPath ?? DEFAULT_JSON_PATH, "jsonPath");
  if (path === jsonPath) {
    throw new OpenApiDefinitionError(`path and jsonPath must be different; both are "${path}".`);
  }
  if (renderer !== undefined && jsonPath.startsWith(`${path}/`)) {
    throw new OpenApiDefinitionError(
      `jsonPath "${jsonPath}" cannot live under the docs page path "${path}/"; the asset route would shadow it.`,
    );
  }
  return { path, jsonPath };
};

export const assertRenderer = (value: unknown): DocsRenderer => {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as DocsRenderer).page !== "function" ||
    typeof (value as DocsRenderer).asset !== "function"
  ) {
    throw new OpenApiDefinitionError("renderer must implement page() and asset().");
  }
  return value as DocsRenderer;
};

export const resolveAuthorize = (value: unknown): DocsAuthorize | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "function")
    throw new OpenApiDefinitionError("authorize must be a function.");
  return value as DocsAuthorize;
};
