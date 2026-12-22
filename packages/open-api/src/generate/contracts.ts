import type { ModuleInput } from "@sunxjs/core";
import type { OpenApiControllerInput } from "../options/types.ts";
import type {
  DocumentInfo,
  JsonSchema,
  OpenApiDocument,
  OperationObject,
  PathItemObject,
  SecurityRequirement,
  SecuritySchemeObject,
  TagObject,
} from "../types.ts";
import { SchemaStore } from "./schemas.ts";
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

export type XTagGroups = NonNullable<OpenApiDocument["x-tagGroups"]>;

export interface BaseDocument {
  readonly paths: Record<string, PathItemObject>;
  readonly operations: OperationObject[];
  readonly store: SchemaStore;
  readonly warnings: Warnings;
  readonly usedOperationIds: Set<string>;
  readonly autoBearerNeeded: boolean;
}

export interface ContributionState {
  readonly paths: Record<string, PathItemObject>;
  readonly schemas: Record<string, JsonSchema>;
  readonly tags: Map<string, TagObject>;
  readonly securitySchemes: Record<string, SecuritySchemeObject>;
}

export interface ContributedOperationInfo {
  readonly label: string;
  readonly tags: readonly string[];
  readonly security: readonly SecurityRequirement[] | undefined;
}
