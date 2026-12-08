import {
  createToken,
  LOGGER,
  MODULES,
  packageLogger,
  type InjectionToken,
  type Logger,
  type ModuleDefinition,
  type ModuleInput,
  type ModuleRegistry,
  type OnApplicationBootstrap,
  type Provider,
  type ResolvedDependencies,
} from "@sunx/core";
import { controllersFromModules, HttpServer, type RouteInfo } from "@sunx/http";
import { buildDocsController, type DocsControllerClass } from "./controller.ts";
import { OpenApiDefinitionError } from "./errors.ts";
import { OpenApiExplorer } from "./explorer.ts";
import { isOpenApiDocsRoute } from "./metadata.ts";
import {
  deduplicateControllers,
  joinRoutePrefix,
  normalizeRoutePrefix,
  resolveAuthorize,
  resolveDocumentInfo,
  resolveOpenApiAsyncOptions,
  resolveOpenApiOptions,
  type ControllerClass,
  type OpenApiAsyncOptions,
  type OpenApiControllerEntry,
  type OpenApiOptions,
  type OpenApiSetup,
  type ResolvedOpenApiOptions,
} from "./options.ts";
import {
  collectRouteInfos,
  generateDocumentFromRoutes,
  generateDocumentFromRoutesAsync,
} from "./generate/document.ts";

const OPENAPI_REPORTER = createToken<Pick<OnApplicationBootstrap, "onApplicationBootstrap">>(
  "sunx:openapi:warning-reporter",
);

interface DocsMount {
  readonly path: string;
  readonly jsonPath: string;
  readonly prefix: string | undefined;
  readonly renderer: ResolvedOpenApiOptions["renderer"];
}

/** 文档路由与用户路由的重叠在发现阶段立即失败，不等待 HTTP 服务器报冲突。 */
const validateDocsRoutes = (routes: readonly RouteInfo[], mount: DocsMount): void => {
  const effectivePath = joinRoutePrefix(mount.prefix, mount.path);
  const effectiveJsonPath = joinRoutePrefix(mount.prefix, mount.jsonPath);
  for (const route of routes) {
    if (isOpenApiDocsRoute(route)) continue;
    if (mount.renderer !== undefined) {
      if (route.path === effectivePath || route.path.startsWith(`${effectivePath}/`)) {
        throw new OpenApiDefinitionError(
          `Route ${route.method} ${route.path} conflicts with the OpenAPI page/assets path "${effectivePath}". ` +
            "The docs path and everything under it are reserved while a renderer is configured.",
        );
      }
    }
    if (route.method === "GET" && route.path === effectiveJsonPath) {
      throw new OpenApiDefinitionError(
        `Route GET ${route.path} conflicts with the OpenAPI document path "${effectiveJsonPath}".`,
      );
    }
  }
};

/** 若当前模块作用域可见的 `HttpServer` 暴露了全局 `prefix`，在未显式配置 `prefix` 时自动对齐。 */
const readServerPrefix = (server: unknown): string | undefined => {
  if (typeof server !== "object" || server === null) return undefined;
  const candidate = (server as { readonly prefix?: unknown }).prefix;
  return typeof candidate === "string" ? normalizeRoutePrefix(candidate) : undefined;
};

/** 从全应用模块注册表扫描所有 `@Controller` class Provider，自动排除文档 Controller 并按类去重。 */
const discoverAppControllers = (
  registry: ModuleRegistry,
  exclude: ControllerClass,
  explicit: readonly OpenApiControllerEntry[],
): readonly OpenApiControllerEntry[] => {
  const descriptors = registry.classProviders();
  const uniqueModules: ModuleInput[] = [];
  const seenModules = new Set<ModuleInput>();
  const ctorByModuleAndToken = new Map<ModuleInput, Map<InjectionToken, ControllerClass>>();

  for (const descriptor of descriptors) {
    if (!seenModules.has(descriptor.module)) {
      seenModules.add(descriptor.module);
      uniqueModules.push(descriptor.module);
    }
    let tokenMap = ctorByModuleAndToken.get(descriptor.module);
    if (tokenMap === undefined) {
      tokenMap = new Map();
      ctorByModuleAndToken.set(descriptor.module, tokenMap);
    }
    tokenMap.set(descriptor.token, descriptor.ctor as ControllerClass);
  }

  const discovered: OpenApiControllerEntry[] = [];
  for (const entry of controllersFromModules(uniqueModules)) {
    const controller =
      typeof entry.controller === "function"
        ? (entry.controller as ControllerClass)
        : ctorByModuleAndToken.get(entry.module!)?.get(entry.controller);
    if (controller === undefined || controller === exclude) continue;
    discovered.push(
      Object.freeze({
        controller,
        ...(entry.module === undefined ? {} : { module: entry.module }),
      }),
    );
  }

  return deduplicateControllers([...explicit, ...discovered]);
};

/**
 * 在 bootstrap 阶段把生成警告写入 Core Logger；默认 Logger 可能静默。
 * 使用工厂而不是类 Provider，避免为一个只读报告器依赖构造元数据/transform。
 */
const warningReporter = {
  provide: OPENAPI_REPORTER,
  inject: [OpenApiExplorer, LOGGER],
  useFactory: (
    explorer: OpenApiExplorer,
    logger: Logger,
  ): Pick<OnApplicationBootstrap, "onApplicationBootstrap"> => ({
    onApplicationBootstrap(): void {
      const output = packageLogger(logger, "openapi");
      for (const warning of explorer.warnings) {
        output.warn(`OpenAPI: ${warning}`, { event: "openapi.warning", warning });
      }
    },
  }),
};

/**
 * 组装自包含的 OpenAPI 模块定义并返回 `OpenApiSetup`：
 * - 返回对象本身符合 `@sunx/core` `DynamicModule` 契约，可直接写入 `imports: [OpenApiModule.forRoot(...)]`；
 * - 同时保留 `setup.module` 与 `setup.controllers` 以 100% 兼容旧接线写法。
 */
const setup = (
  DocsController: DocsControllerClass,
  explorerProvider: Provider<OpenApiExplorer>,
  imports: readonly ModuleInput[] = [],
): OpenApiSetup => {
  const module: ModuleDefinition = Object.freeze({
    name: "OpenApiModule",
    imports: Object.freeze([...imports]),
    providers: Object.freeze([
      explorerProvider,
      {
        provide: DocsController,
        useClass: DocsController,
        inject: [OpenApiExplorer],
        eager: false,
      },
      warningReporter,
    ]),
    exports: Object.freeze([OpenApiExplorer]),
  });

  return Object.freeze({
    module,
    controllers: Object.freeze([Object.freeze({ controller: DocsController })]),
  });
};

export class OpenApiModule {
  /**
   * 创建 OpenAPI 动态模块：可直接放入 `imports: [OpenApiModule.forRoot(...)]`，
   * 也保留 `.module` / `.controllers` 兼容旧接线方式。
   *
   * - 未传入 `controllers` 与 `modules` 且未关闭 `autoDiscover` 时，在 `app.init()` 阶段通过
   *   `MODULES` 自动发现全应用图中的全部 `@Controller`（自动排除文档 Controller）；
   * - 传入 `modules` 时默认递归扫描嵌套 `imports`（可用 `recursive: false` 关闭）；
   * - 含 `contribute` 或启用全图自动发现时，Explorer 在 `init` 阶段异步解析。
   *
   * ```ts
   * const app = createApp({
   *   name: "Root",
   *   imports: [
   *     usersModule,
   *     HttpModule.forRoot({ server: { port: 3000 } }),
   *     OpenApiModule.forRoot({ title: "Payments", version: "1.4.0" }),
   *   ],
   * });
   * ```
   */
  static forRoot(options: OpenApiOptions): OpenApiSetup {
    const config = resolveOpenApiOptions(options);
    const DocsController = buildDocsController(config);

    if (config.autoDiscover) {
      return setup(DocsController, {
        provide: OpenApiExplorer,
        inject: [MODULES, { token: HttpServer, optional: true }],
        eager: true,
        useFactory: async (registry: ModuleRegistry, httpServer: HttpServer | undefined) => {
          const prefix = config.prefix ?? readServerPrefix(httpServer);
          const effectiveConfig: ResolvedOpenApiOptions = Object.freeze({ ...config, prefix });
          const controllers = discoverAppControllers(registry, DocsController, config.controllers);
          const routes = collectRouteInfos(controllers, prefix);
          validateDocsRoutes(routes, effectiveConfig);
          const generated =
            config.contribute.length > 0
              ? await generateDocumentFromRoutesAsync(routes, effectiveConfig)
              : generateDocumentFromRoutes(routes, effectiveConfig);
          return new OpenApiExplorer(generated, effectiveConfig);
        },
      });
    }

    const routes = collectRouteInfos(config.controllers, config.prefix);
    validateDocsRoutes(routes, config);

    if (config.contribute.length > 0) {
      return setup(DocsController, {
        provide: OpenApiExplorer,
        useFactory: async () =>
          new OpenApiExplorer(await generateDocumentFromRoutesAsync(routes, config), config),
        eager: true,
      });
    }

    const generated = generateDocumentFromRoutes(routes, config);
    const explorer = new OpenApiExplorer(generated, config);
    return setup(DocsController, { provide: OpenApiExplorer, useValue: explorer });
  }

  /**
   * 从容器读取文档信息、authorize、贡献者与可选 prefix；可直接写入 `imports: [OpenApiModule.forRootAsync(...)]`。
   * 省略 `controllers` 与 `modules` 且未关闭 `autoDiscover` 时同样自动发现全应用图中的全部 `@Controller`。
   *
   * ```ts
   * OpenApiModule.forRootAsync({
   *   imports: [configModule],
   *   inject: [AppConfig],
   *   useFactory: (config: AppConfig) => ({
   *     title: config.name,
   *     version: config.version,
   *     authorize: (req) => req.headers.get("x-docs-token") === config.docsToken,
   *   }),
   * });
   * ```
   */
  static forRootAsync<const D extends readonly InjectionToken[] = readonly []>(
    options: OpenApiAsyncOptions<D>,
  ): OpenApiSetup {
    const resolved = resolveOpenApiAsyncOptions(options);
    const DocsController = buildDocsController({
      path: resolved.path,
      jsonPath: resolved.jsonPath,
      renderer: resolved.renderer,
    });

    const staticRoutes = resolved.autoDiscover
      ? undefined
      : collectRouteInfos(resolved.controllers, resolved.prefix);
    if (staticRoutes !== undefined) {
      validateDocsRoutes(staticRoutes, resolved);
    }

    return setup(
      DocsController,
      {
        provide: OpenApiExplorer,
        inject: [MODULES, { token: HttpServer, optional: true }, ...resolved.inject],
        eager: true,
        useFactory: async (
          registry: ModuleRegistry,
          httpServer: HttpServer | undefined,
          ...deps: ResolvedDependencies<D>
        ) => {
          const result = await resolved.useFactory(...deps);
          const info = resolveDocumentInfo(result);
          const authorize = resolveAuthorize(result.authorize);
          const factoryPrefix = normalizeRoutePrefix(result.prefix);
          const prefix = factoryPrefix ?? resolved.prefix ?? readServerPrefix(httpServer);

          const controllers = resolved.autoDiscover
            ? discoverAppControllers(registry, DocsController, resolved.controllers)
            : resolved.controllers;
          const routes =
            !resolved.autoDiscover && prefix === resolved.prefix && staticRoutes !== undefined
              ? staticRoutes
              : collectRouteInfos(controllers, prefix);

          const config: ResolvedOpenApiOptions = Object.freeze({
            ...info,
            controllers,
            autoDiscover: resolved.autoDiscover,
            prefix,
            path: resolved.path,
            jsonPath: resolved.jsonPath,
            renderer: resolved.renderer,
            authorize,
          });
          if (resolved.autoDiscover || prefix !== resolved.prefix) {
            validateDocsRoutes(routes, config);
          }
          return new OpenApiExplorer(await generateDocumentFromRoutesAsync(routes, config), config);
        },
      },
      resolved.imports,
    );
  }
}
