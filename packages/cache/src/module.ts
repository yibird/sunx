import {
  createToken,
  defineModule,
  LOGGER,
  type DynamicModule,
  type Logger,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { Cache, createCache } from "./cache/index.ts";
import { CacheConfigurationError } from "./errors.ts";
import { normalizeCacheOptions } from "./options.ts";
import { type CacheModuleAsyncOptions, type CacheModuleOptions } from "./config.ts";
import { isArray, isBoolean, isFunc } from "@sunxjs/core/internal";

/** 模块内部用于传递缓存选项的私有 Token。 */
const CACHE_OPTIONS = createToken<CacheModuleOptions | undefined>("sunx:cache:options");
const CACHE_BASE_MODULE = defineModule({ name: "CacheModule" });

/**
 * 统一的 `Cache` Provider 定义：
 * - 复用 Core 容器的 `LOGGER` 作为默认日志器；
 * - 校验同步/异步产出的配置对象（防止 `forRootAsync` 返回 `null`/原始值导致运行时异常）；
 * - 交由 `createCache()` 统一附加 `package: "cache"` 日志字段并完成初始化。
 */
const cacheProvider = {
  provide: Cache,
  inject: [CACHE_OPTIONS, LOGGER],
  useFactory: (config: CacheModuleOptions | undefined, logger: Logger) => {
    if (
      config !== undefined &&
      (typeof config !== "object" || config === null || isArray(config))
    ) {
      throw new CacheConfigurationError("CacheModule options must be a plain object.");
    }
    const resolved = config ?? {};
    return createCache({ ...resolved, logger: resolved.logger ?? logger });
  },
};

function assertOptionalGlobal(value: unknown, caller: string): boolean {
  if (value === undefined) return false;
  if (!isBoolean(value)) {
    throw new CacheConfigurationError(`${caller} global must be a boolean.`);
  }
  return value;
}

/**
 * 将 `Cache` 作为普通 `@sunxjs/core` Provider 注册的动态模块，不引入第二套生命周期或 DI。
 * - 需要注入 `Cache` 的业务模块导入同一个 `forRoot()` / `forRootAsync()` 返回值即可（或显式传 `global: true`）；
 * - `app.stop()` / `app.close()` 以及 `app.init()` / `app.start()` 失败回滚都会自动关闭托管缓存资源。
 */
export class CacheModule {
  /** 使用静态配置注册缓存模块，并即刻校验配置合法性。 */
  static forRoot(options: CacheModuleOptions = {}): DynamicModule {
    normalizeCacheOptions(options);
    const global = assertOptionalGlobal(options.global, "CacheModule.forRoot");
    return {
      module: CACHE_BASE_MODULE,
      rootToken: Cache,
      global,
      providers: [{ provide: CACHE_OPTIONS, useValue: options }, cacheProvider],
      exports: [Cache],
    };
  }

  /**
   * 从 Core 容器依赖异步构造缓存配置并注册缓存模块。
   * 调用时即刻校验外层异步配置结构，防止非法 `useFactory` / `imports` / `inject` 延迟到容器启动期才暴露。
   */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: CacheModuleAsyncOptions<D>,
  ): DynamicModule {
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new CacheConfigurationError("CacheModule.forRootAsync options must be an object.");
    }
    if (!isFunc(options.useFactory)) {
      throw new CacheConfigurationError("CacheModule.forRootAsync requires a useFactory function.");
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new CacheConfigurationError("CacheModule.forRootAsync imports must be an array.");
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new CacheConfigurationError("CacheModule.forRootAsync inject must be an array.");
    }
    const global = assertOptionalGlobal(options.global, "CacheModule.forRootAsync");
    return {
      module: CACHE_BASE_MODULE,
      rootToken: Cache,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: CACHE_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) =>
            await options.useFactory(...(dependencies as ResolvedDependencies<D>)),
        },
        cacheProvider,
      ],
      exports: [Cache],
    };
  }
}
