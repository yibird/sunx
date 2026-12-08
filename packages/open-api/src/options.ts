import {
  readModuleDefinition,
  type AsyncModuleConfig,
  type DynamicModule,
  type InjectionToken,
  type ModuleDefinition,
  type ModuleInput,
  type ResolvedDependencies,
} from "@sunx/core";
import { controllersFromModules, type ControllerEntry } from "@sunx/http";
import { OpenApiDefinitionError } from "./errors.ts";
import type { DocsRenderer } from "./renderer.ts";
import type {
  DocumentContributor,
  DocumentInfo,
  SecurityRequirement,
  SecuritySchemeObject,
  SecuritySchemeType,
  ServerObject,
  SpecVersion,
  TagGroup,
} from "./types.ts";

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
   * 未显式提供 `controllers` 与 `modules` 时，是否通过 `@sunx/core` 的 `MODULES` 自动发现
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

/** 将 `inject` Token 元组映射为工厂参数类型；直接复用 `@sunx/core` 的 `ResolvedDependencies`。 */
export type ResolvedDeps<D extends readonly InjectionToken[]> = ResolvedDependencies<D>;

/**
 * 异步配置（复用 `@sunx/core` 的 `AsyncModuleConfig`）。挂载路径、Controller、modules 与 Renderer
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

/**
 * `OpenApiModule.forRoot()` / `forRootAsync()` 返回值：
 * 本身即是合法的 `@sunx/core` `DynamicModule`，可直接放入 `imports: [OpenApiModule.forRoot(...)]`；
 * 同时保留 `module` 与 `controllers` 字段以 100% 兼容旧接线写法。
 */
export interface OpenApiSetup extends DynamicModule {
  /** 底层自包含模块定义，兼容旧写法 `imports: [openApi.module]`。 */
  readonly module: ModuleDefinition;
  /** 追加到 `HttpModuleOptions.controllers` 的文档路由（手动接线时使用）。 */
  readonly controllers: readonly ControllerEntry[];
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

const DEFAULT_PATH = "/docs";
const DEFAULT_JSON_PATH = "/openapi.json";
const SECURITY_TYPES = new Set<SecuritySchemeType>([
  "http",
  "apiKey",
  "oauth2",
  "openIdConnect",
  "mutualTLS",
]);

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new OpenApiDefinitionError(`${field} must be a non-empty string.`);
  }
  return value;
};

const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new OpenApiDefinitionError(`${field} must be a string.`);
  return value;
};

const normalizeServers = (value: unknown): readonly ServerObject[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("servers must be an array.");
  const servers = value.map((entry, index): ServerObject => {
    if (!isPlainObject(entry)) {
      throw new OpenApiDefinitionError(`servers[${index}] must be an object.`);
    }
    const url = nonEmptyString(entry["url"], `servers[${index}].url`);
    const description = optionalString(entry["description"], `servers[${index}].description`);
    return Object.freeze({
      url,
      ...(description === undefined ? {} : { description }),
    });
  });
  return servers.length === 0 ? undefined : Object.freeze(servers);
};

const normalizeSecuritySchemes = (
  value: unknown,
): Readonly<Record<string, SecuritySchemeObject>> | undefined => {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new OpenApiDefinitionError("securitySchemes must be an object.");
  }

  const output: Record<string, SecuritySchemeObject> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (name === "")
      throw new OpenApiDefinitionError("securitySchemes keys must be non-empty strings.");
    if (!isPlainObject(raw)) {
      throw new OpenApiDefinitionError(`securitySchemes.${name} must be an object.`);
    }
    const type = raw["type"];
    if (typeof type !== "string" || !SECURITY_TYPES.has(type as SecuritySchemeType)) {
      throw new OpenApiDefinitionError(
        `securitySchemes.${name}.type must be one of http, apiKey, oauth2, openIdConnect, mutualTLS.`,
      );
    }
    const description = optionalString(raw["description"], `securitySchemes.${name}.description`);
    const scheme =
      type === "http" ? optionalString(raw["scheme"], `securitySchemes.${name}.scheme`) : undefined;
    const bearerFormat =
      type === "http"
        ? optionalString(raw["bearerFormat"], `securitySchemes.${name}.bearerFormat`)
        : undefined;
    const keyName =
      type === "apiKey" ? optionalString(raw["name"], `securitySchemes.${name}.name`) : undefined;
    const keyIn = type === "apiKey" ? raw["in"] : undefined;

    if (type === "http" && (scheme === undefined || scheme.trim() === "")) {
      throw new OpenApiDefinitionError(`securitySchemes.${name}.scheme is required for http.`);
    }
    if (type === "apiKey") {
      if (keyName === undefined || keyName.trim() === "") {
        throw new OpenApiDefinitionError(`securitySchemes.${name}.name is required for apiKey.`);
      }
      if (keyIn !== "header" && keyIn !== "query" && keyIn !== "cookie") {
        throw new OpenApiDefinitionError(
          `securitySchemes.${name}.in must be header, query or cookie for apiKey.`,
        );
      }
    }
    if (type === "oauth2" && !isPlainObject(raw["flows"])) {
      throw new OpenApiDefinitionError(`securitySchemes.${name}.flows is required for oauth2.`);
    }
    if (type === "openIdConnect") {
      nonEmptyString(raw["openIdConnectUrl"], `securitySchemes.${name}.openIdConnectUrl`);
    }

    // 仅复制当前 scheme 类型合法的专有字段，避免将 scheme/bearerFormat 泄漏到非 http 方案上
    const base = description === undefined ? {} : { description };
    if (type === "http") {
      output[name] = Object.freeze({
        type: "http" as const,
        ...base,
        scheme: scheme as string,
        ...(bearerFormat === undefined ? {} : { bearerFormat }),
      });
    } else if (type === "apiKey") {
      output[name] = Object.freeze({
        type: "apiKey" as const,
        ...base,
        in: keyIn as "header" | "query" | "cookie",
        name: keyName as string,
      });
    } else if (type === "oauth2") {
      output[name] = Object.freeze({
        type: "oauth2" as const,
        ...base,
        flows: raw["flows"] as Readonly<Record<string, unknown>>,
      });
    } else if (type === "openIdConnect") {
      output[name] = Object.freeze({
        type: "openIdConnect" as const,
        ...base,
        openIdConnectUrl: raw["openIdConnectUrl"] as string,
      });
    } else {
      output[name] = Object.freeze({
        type: "mutualTLS" as const,
        ...base,
      });
    }
  }
  return Object.keys(output).length === 0 ? undefined : Object.freeze(output);
};

const normalizeSecurity = (
  value: unknown,
  field: string,
): readonly SecurityRequirement[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new OpenApiDefinitionError(`${field} must be an array.`);
  const output = value.map((requirement, index): SecurityRequirement => {
    if (!isPlainObject(requirement)) {
      throw new OpenApiDefinitionError(`${field}[${index}] must be an object.`);
    }
    const normalized: Record<string, readonly string[]> = {};
    for (const [name, scopes] of Object.entries(requirement)) {
      if (name === "") {
        throw new OpenApiDefinitionError(`${field}[${index}] has an empty scheme name.`);
      }
      if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) {
        throw new OpenApiDefinitionError(`${field}[${index}].${name} must be an array of strings.`);
      }
      normalized[name] = Object.freeze([...scopes]);
    }
    return Object.freeze(normalized);
  });
  return Object.freeze(output);
};

const normalizeTagGroups = (value: unknown, specVersion: SpecVersion): readonly TagGroup[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("tagGroups must be an array.");

  const groups: TagGroup[] = [];
  const groupNames = new Set<string>();
  const parentOf = new Map<string, string>();

  for (const [index, raw] of value.entries()) {
    if (!isPlainObject(raw)) {
      throw new OpenApiDefinitionError(`tagGroups[${index}] must be an object.`);
    }
    const name = nonEmptyString(raw["name"], `tagGroups[${index}].name`);
    if (groupNames.has(name)) {
      throw new OpenApiDefinitionError(`tagGroups contains duplicate group "${name}".`);
    }
    groupNames.add(name);

    if (!Array.isArray(raw["tags"])) {
      throw new OpenApiDefinitionError(`tagGroups[${index}].tags must be an array.`);
    }
    const tags: string[] = [];
    const own = new Set<string>();
    for (const [tagIndex, tag] of raw["tags"].entries()) {
      if (typeof tag !== "string" || tag.trim() === "") {
        throw new OpenApiDefinitionError(
          `tagGroups[${index}].tags[${tagIndex}] must be a non-empty string.`,
        );
      }
      if (own.has(tag)) {
        throw new OpenApiDefinitionError(`tagGroups[${index}] contains "${tag}" more than once.`);
      }
      own.add(tag);
      const earlier = parentOf.get(tag);
      if (earlier !== undefined) {
        throw new OpenApiDefinitionError(
          `Tag "${tag}" is in both the "${earlier}" and the "${name}" tag groups; a tag nests under one group.`,
        );
      }
      parentOf.set(tag, name);
      tags.push(tag);
    }

    const description = optionalString(raw["description"], `tagGroups[${index}].description`);
    groups.push(
      Object.freeze({
        name,
        ...(description === undefined ? {} : { description }),
        tags: Object.freeze(tags),
      }),
    );
  }

  if (specVersion === "3.2.0") {
    for (const group of groups) {
      const seen = new Set<string>([group.name]);
      for (
        let current = parentOf.get(group.name);
        current !== undefined;
        current = parentOf.get(current)
      ) {
        if (seen.has(current)) {
          throw new OpenApiDefinitionError(
            `Tag group "${current}" contains itself through ${[...seen, current].join(" > ")}.`,
          );
        }
        seen.add(current);
      }
    }
  }

  return Object.freeze(groups);
};

const normalizeContributors = (value: unknown): readonly DocumentContributor[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("contribute must be an array.");
  for (const [index, contributor] of value.entries()) {
    if (typeof contributor === "function") continue;
    if (isPlainObject(contributor)) continue;
    throw new OpenApiDefinitionError(
      `contribute[${index}] must be a DocumentFragment, DocumentSource or function.`,
    );
  }
  return Object.freeze([...value] as DocumentContributor[]);
};

const normalizeSpecVersion = (value: unknown): SpecVersion => {
  if (value === undefined) return "3.1.0";
  if (value !== "3.1.0" && value !== "3.2.0") {
    throw new OpenApiDefinitionError('specVersion must be "3.1.0" or "3.2.0".');
  }
  return value;
};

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

/** 合并全局路由前缀与单条路由路径，语义与 `@sunx/http` 的 `joinRoutePath` 一致。 */
export const joinRoutePrefix = (prefix: string | undefined, path: string): string => {
  if (prefix === undefined) return path;
  const right = path === "" || path === "/" ? "" : path.startsWith("/") ? path : `/${path}`;
  const joined = `${prefix}${right}` || "/";
  const collapsed = joined.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
};

const normalizeBooleanOption = (value: unknown, field: string, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new OpenApiDefinitionError(`${field} must be a boolean.`);
  }
  return value;
};

/** 规范化文档/JSON 挂载路径：折叠连续斜杠并移除尾部斜杠，与 `@sunx/http` 的 `joinRoutePath` 保持一致。 */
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

const resolveMounts = (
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

const assertRenderer = (value: unknown): DocsRenderer => {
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

const isControllerClass = (value: unknown): value is ControllerClass =>
  typeof value === "function" && typeof value.prototype === "object";

/**
 * 规范化并校验 `controllers` 数组：同时接受裸 Controller 类（如 `[UsersController]`）
 * 与完整条目对象（`{ controller, module? }`），非法元素立即抛出 `OpenApiDefinitionError`。
 */
const normalizeControllers = (value: unknown): readonly OpenApiControllerEntry[] => {
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("controllers must be an array.");
  return Object.freeze(
    value.map((entry, index): OpenApiControllerEntry => {
      if (isControllerClass(entry)) {
        return Object.freeze({ controller: entry });
      }
      if (!isPlainObject(entry)) {
        throw new OpenApiDefinitionError(
          `controllers[${index}] must be a controller class or { controller, module? } entry.`,
        );
      }
      const controller = entry["controller"];
      if (!isControllerClass(controller)) {
        throw new OpenApiDefinitionError(
          `controllers[${index}].controller must be a controller class.`,
        );
      }
      const mod = entry["module"];
      if (mod !== undefined && typeof mod !== "function" && !isPlainObject(mod)) {
        throw new OpenApiDefinitionError(
          `controllers[${index}].module must be a module definition or @Module class.`,
        );
      }
      return entry as unknown as OpenApiControllerEntry;
    }),
  );
};

const normalizeModules = (value: unknown): readonly ModuleInput[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("modules must be an array.");
  return Object.freeze(
    value.map((entry, index) => {
      try {
        readModuleDefinition(entry as ModuleInput);
      } catch (cause) {
        throw new OpenApiDefinitionError(
          `modules[${index}] must be a module definition or a class decorated with @Module.`,
          { cause },
        );
      }
      return entry as ModuleInput;
    }),
  );
};

const tryReadModuleDefinition = (input: ModuleInput): ModuleDefinition | undefined => {
  try {
    return readModuleDefinition(input);
  } catch {
    return undefined;
  }
};

/** 递归展开模块的 `imports` 依赖子图（含 `DynamicModule.module` 基础模块），保留顺序并防止循环依赖死循环。 */
const expandModules = (
  modules: readonly ModuleInput[],
  recursive: boolean,
): readonly ModuleInput[] => {
  if (!recursive || modules.length === 0) return modules;

  const expanded: ModuleInput[] = [];
  const visited = new Set<ModuleInput>();

  const visit = (current: ModuleInput): void => {
    if (visited.has(current)) return;
    visited.add(current);
    expanded.push(current);

    const definition = tryReadModuleDefinition(current);
    if (definition === undefined) return;

    const base = (definition as Partial<DynamicModule>).module;
    const baseDef = base === undefined ? undefined : tryReadModuleDefinition(base);
    if (baseDef?.imports !== undefined) {
      for (const imported of baseDef.imports) visit(imported);
    }

    if (definition.imports !== undefined) {
      for (const imported of definition.imports) visit(imported);
    }
  };

  for (const mod of modules) visit(mod);
  return Object.freeze(expanded);
};

/** 按 Controller 类本身去重，并在先到条目省略 `module` 时用后续条目的模块信息补全。 */
export const deduplicateControllers = (
  entries: readonly OpenApiControllerEntry[],
): readonly OpenApiControllerEntry[] => {
  const indexByController = new Map<ControllerClass, number>();
  const merged: OpenApiControllerEntry[] = [];
  for (const entry of entries) {
    const existingIndex = indexByController.get(entry.controller);
    if (existingIndex !== undefined) {
      if (merged[existingIndex]?.module === undefined && entry.module !== undefined) {
        merged[existingIndex] = entry;
      }
      continue;
    }
    indexByController.set(entry.controller, merged.length);
    merged.push(entry);
  }
  return Object.freeze(merged);
};

/**
 * 合并显式 `controllers` 与 `modules` 自动发现结果，并按 Controller 类本身去重：
 * 即使显式条目省略了 `module`，也不会与模块扫描结果重复注册，且会补全诊断用模块信息。
 */
const mergeControllers = (
  explicit: readonly OpenApiControllerEntry[],
  modules: readonly ModuleInput[],
  recursive: boolean,
): readonly OpenApiControllerEntry[] => {
  const targetModules = expandModules(modules, recursive);
  const discovered = controllersFromModules(targetModules).filter(
    (entry): entry is OpenApiControllerEntry => typeof entry.controller === "function",
  );
  return deduplicateControllers([...explicit, ...discovered]);
};

/** 解析并合并 `controllers` 与 `modules` 声明，供模块接线与无容器生成器共用。 */
export const resolveControllers = (
  controllers: unknown,
  modules: unknown,
  recursive: unknown = true,
): readonly OpenApiControllerEntry[] =>
  mergeControllers(
    controllers === undefined ? Object.freeze([]) : normalizeControllers(controllers),
    normalizeModules(modules),
    normalizeBooleanOption(recursive, "recursive", true),
  );

/**
 * 校验文档信息。forRoot 与 forRootAsync 的工厂结果共用同一套规则。
 */
export function resolveDocumentInfo(info: DocumentInfo): ResolvedDocumentInfo {
  if (!isPlainObject(info)) {
    throw new OpenApiDefinitionError("document info must be an object.");
  }
  const title = nonEmptyString(info.title, "title");
  const version = nonEmptyString(info.version, "version");
  const description = optionalString(info.description, "description");
  const servers = normalizeServers(info.servers);
  const specVersion = normalizeSpecVersion(info.specVersion);
  const tagGroups = normalizeTagGroups(info.tagGroups, specVersion);
  const security = normalizeSecurity(info.security, "security");
  const securitySchemes = normalizeSecuritySchemes(info.securitySchemes);
  const contribute = normalizeContributors(info.contribute);

  return Object.freeze({
    title,
    version,
    ...(description === undefined ? {} : { description }),
    ...(servers === undefined ? {} : { servers }),
    specVersion,
    tagGroups,
    ...(security === undefined ? {} : { security }),
    ...(securitySchemes === undefined ? {} : { securitySchemes }),
    contribute,
  });
}

/**
 * 校验并规范化同步模块配置。挂载路径在这里固定，文档 Controller 才能在类定义时写入装饰器。
 */
export function resolveOpenApiOptions(options: OpenApiOptions): ResolvedOpenApiOptions {
  if (!isPlainObject(options)) {
    throw new OpenApiDefinitionError("OpenApiModule.forRoot() requires an options object.");
  }

  const info = resolveDocumentInfo(options);
  const controllers = resolveControllers(options.controllers, options.modules, options.recursive);
  const autoDiscover = normalizeBooleanOption(
    options.autoDiscover,
    "autoDiscover",
    options.controllers === undefined && options.modules === undefined,
  );
  const prefix = normalizeRoutePrefix(options.prefix);
  const renderer = options.renderer === undefined ? undefined : assertRenderer(options.renderer);
  const authorize = resolveAuthorize(options.authorize);
  const mounts = resolveMounts(options, renderer);

  return Object.freeze({
    ...info,
    controllers,
    autoDiscover,
    prefix,
    ...mounts,
    renderer,
    authorize,
  });
}

/**
 * 校验异步配置的静态部分。文档信息与 authorize 在工厂执行后由 resolveDocumentInfo 校验。
 */
export function resolveOpenApiAsyncOptions<const D extends readonly InjectionToken[]>(
  options: OpenApiAsyncOptions<D>,
): ResolvedOpenApiAsyncOptions<D> {
  if (!isPlainObject(options)) {
    throw new OpenApiDefinitionError("OpenApiModule.forRootAsync() requires an options object.");
  }
  const controllers = resolveControllers(options.controllers, options.modules, options.recursive);
  const autoDiscover = normalizeBooleanOption(
    options.autoDiscover,
    "autoDiscover",
    options.controllers === undefined && options.modules === undefined,
  );
  const prefix = normalizeRoutePrefix(options.prefix);
  const renderer = options.renderer === undefined ? undefined : assertRenderer(options.renderer);
  const mounts = resolveMounts(options, renderer);

  const imports =
    options.imports === undefined
      ? Object.freeze([])
      : Array.isArray(options.imports)
        ? Object.freeze([...options.imports])
        : (() => {
            throw new OpenApiDefinitionError("imports must be an array.");
          })();

  const inject: D =
    options.inject === undefined
      ? (Object.freeze([]) as unknown as D)
      : Array.isArray(options.inject)
        ? (Object.freeze([...options.inject]) as unknown as D)
        : (() => {
            throw new OpenApiDefinitionError("inject must be an array.");
          })();

  if (typeof options.useFactory !== "function") {
    throw new OpenApiDefinitionError("useFactory must be a function.");
  }
  if ((inject as readonly unknown[]).length < options.useFactory.length) {
    throw new OpenApiDefinitionError(
      `useFactory expects ${options.useFactory.length} argument(s) but inject has ${(inject as readonly unknown[]).length}.`,
    );
  }

  return Object.freeze({
    controllers,
    autoDiscover,
    prefix,
    ...mounts,
    renderer,
    imports,
    inject,
    useFactory: options.useFactory,
  });
}
