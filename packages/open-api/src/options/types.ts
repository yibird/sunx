import type {
  AsyncModuleConfig,
  InjectionToken,
  ModuleInput,
  ResolvedDependencies,
} from "@sunxjs/core";
import type { ControllerEntry } from "@sunxjs/http";
import type { DocsRenderer } from "../renderer.ts";
import type { DocumentContributor, DocumentInfo, SpecVersion, TagGroup } from "../types.ts";

/** 与 @Controller 装饰器接受的目标一致；文档化只支持类 token。 */
export type ControllerClass = abstract new (...args: never[]) => object;

export type OpenApiControllerEntry = ControllerEntry & {
  readonly controller: ControllerClass;
};

/** 允许直接传 Controller 类 token，或带 `module` 等字段的完整条目（与 HttpModule 一致）。 */
export type OpenApiControllerInput = ControllerClass | OpenApiControllerEntry;

/**
 * 文档、页面和页面资源的统一访问控制。
 * `true` 放行；`Response` 原样发送；其他值按拒绝处理（404）。
 */
export type DocsAuthorize = (request: Request) => boolean | Response | Promise<boolean | Response>;

export interface OpenApiOptions extends DocumentInfo {
  /** 显式 Controller 列表（支持裸类或条目对象）；与 modules 可单独或同时提供。 */
  readonly controllers?: readonly OpenApiControllerInput[];

  /**
   * 扫描这些模块（默认递归遍历 `imports` 依赖子图）中的 `@Controller` class Provider。
   * 省略 `controllers` 与 `modules` 且未关闭 `autoDiscover` 时，自动发现全应用图中的全部 `@Controller`。
   */
  readonly modules?: readonly ModuleInput[];

  /** 扫描 `modules` 时是否递归遍历嵌套 `imports`；默认 `true`（自动去重并防循环引用）。 */
  readonly recursive?: boolean;

  /**
   * 未显式提供 `controllers` 与 `modules` 时，是否通过 `@sunxjs/core` 的 `MODULES` 自动发现
   * 应用图中的全部 `@Controller`（自动排除文档 Controller）；默认 `true`。
   */
  readonly autoDiscover?: boolean;

  /** 全局路由前缀（如 `"/api/v1"`），与 `HttpModuleOptions.prefix` 对齐并自动拼接到生成的路径前。 */
  readonly prefix?: string;

  /** 文档页面路径，默认 "/docs"。没有 renderer 时不使用。 */
  readonly path?: string;

  /** JSON 文档路径，默认 "/openapi.json"。 */
  readonly jsonPath?: string;

  /** 文档 UI。缺省只提供 JSON。 */
  readonly renderer?: DocsRenderer;

  /** 文档、页面和页面资源的统一访问控制；缺省公开。 */
  readonly authorize?: DocsAuthorize;
}

/** forRootAsync 工厂返回的、可以依赖容器配置的部分。 */
export interface OpenApiAsyncResult extends DocumentInfo {
  readonly authorize?: DocsAuthorize;
  /** 可选覆盖全局路由前缀（如从配置中心读取的 API 前缀）。 */
  readonly prefix?: string;
}

/** 将 `inject` Token 元组映射为工厂参数类型；直接复用 `@sunxjs/core` 的 `ResolvedDependencies`。 */
export type ResolvedDeps<D extends readonly InjectionToken[]> = ResolvedDependencies<D>;

/**
 * 异步配置（复用 `@sunxjs/core` 的 `AsyncModuleConfig`）。挂载路径、Controller、modules 与 Renderer
 * 必须在接线期确定；文档信息、贡献者、安全配置、authorize 与可选 prefix 可以来自容器。
 */
export interface OpenApiAsyncOptions<
  D extends readonly InjectionToken[] = readonly [],
> extends AsyncModuleConfig<OpenApiAsyncResult, D> {
  readonly controllers?: readonly OpenApiControllerInput[];
  readonly modules?: readonly ModuleInput[];
  /** 扫描 `modules` 时是否递归遍历嵌套 `imports`；默认 `true`。 */
  readonly recursive?: boolean;
  /** 未显式提供 `controllers` 与 `modules` 时是否自动发现全应用 `@Controller`；默认 `true`。 */
  readonly autoDiscover?: boolean;
  /** 全局路由前缀（如 `"/api/v1"`），与 `HttpModuleOptions.prefix` 对齐。 */
  readonly prefix?: string;
  readonly path?: string;
  readonly jsonPath?: string;
  readonly renderer?: DocsRenderer;
}

export interface ResolvedDocumentInfo extends DocumentInfo {
  readonly specVersion: SpecVersion;
  readonly tagGroups: readonly TagGroup[];
  readonly contribute: readonly DocumentContributor[];
}

export interface ResolvedOpenApiOptions extends ResolvedDocumentInfo {
  readonly controllers: readonly OpenApiControllerEntry[];
  readonly autoDiscover: boolean;
  readonly prefix: string | undefined;
  readonly path: string;
  readonly jsonPath: string;
  readonly renderer: DocsRenderer | undefined;
  readonly authorize: DocsAuthorize | undefined;
}

export interface ResolvedOpenApiAsyncOptions<D extends readonly InjectionToken[]> extends Omit<
  ResolvedOpenApiOptions,
  | "authorize"
  | "title"
  | "version"
  | "description"
  | "servers"
  | "specVersion"
  | "tagGroups"
  | "security"
  | "securitySchemes"
  | "contribute"
> {
  readonly imports: readonly ModuleInput[];
  readonly inject: D;
  readonly useFactory: (
    ...deps: ResolvedDependencies<D>
  ) => OpenApiAsyncResult | Promise<OpenApiAsyncResult>;
}
