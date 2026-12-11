import {
  defineModule,
  LOGGER,
  MODULES,
  packageLogger,
  type DynamicModule,
  type Logger,
  type ModuleRegistry,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunx/core";
import { HttpDefinitionError } from "../error/errors.ts";
import { HttpServer } from "../server/http-server.ts";
import type { HttpModuleAsyncOptions, HttpModuleOptions } from "./options.ts";
import { HTTP_OPTIONS } from "./tokens.ts";

const HTTP_BASE_MODULE = defineModule({ name: "HttpModule" });

function createServerProvider(ownerModule: () => DynamicModule) {
  return {
    provide: HttpServer,
    inject: [HTTP_OPTIONS, MODULES, LOGGER],
    useFactory: (config: HttpModuleOptions, modules: ModuleRegistry, logger: Logger) =>
      new HttpServer(config, modules, packageLogger(logger, "http"), ownerModule()),
  };
}

/** HTTP 生命周期以普通 Core Module + Provider 接入，不引入第二套扩展系统。 */
export class HttpModule {
  /** 使用静态配置创建 HTTP 动态模块并导出 `HttpServer`。 */
  static forRoot(options: HttpModuleOptions = {}): DynamicModule {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new HttpDefinitionError("HttpModule.forRoot() options must be an object.");
    }
    let dynamicModule!: DynamicModule;
    dynamicModule = {
      module: HTTP_BASE_MODULE,
      rootToken: HttpServer,
      imports: [...(options.imports ?? [])],
      providers: [
        { provide: HTTP_OPTIONS, useValue: options },
        createServerProvider(() => dynamicModule),
      ],
      exports: [HttpServer],
    };
    return dynamicModule;
  }

  /** 从容器异步构造 HTTP 选项；工厂依赖与目标模块共用 `imports`，返回值必须为配置对象或 `undefined`。 */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: HttpModuleAsyncOptions<D>,
  ): DynamicModule {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new HttpDefinitionError("HttpModule.forRootAsync() options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new HttpDefinitionError("HttpModule.forRootAsync() requires a useFactory function.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new HttpDefinitionError("HttpModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new HttpDefinitionError("HttpModule.forRootAsync() inject must be an array.");
    }
    let dynamicModule!: DynamicModule;
    dynamicModule = {
      module: HTTP_BASE_MODULE,
      rootToken: HttpServer,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: HTTP_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) => {
            const resolved = await options.useFactory(...(dependencies as ResolvedDependencies<D>));
            if (resolved === undefined) return {};
            if (resolved === null || typeof resolved !== "object" || Array.isArray(resolved)) {
              throw new HttpDefinitionError(
                "HttpModule.forRootAsync() factory must return an options object or undefined.",
              );
            }
            return resolved;
          },
        },
        createServerProvider(() => dynamicModule),
      ],
      exports: [HttpServer],
    };
    return dynamicModule;
  }
}
