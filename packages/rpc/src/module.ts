import {
  createToken,
  defineModule,
  EVENT_BUS,
  Injectable,
  LOGGER,
  MODULES,
  type AsyncModuleConfig,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ModuleInput,
  type ModuleRegistry,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { RpcConfigurationError } from "./errors.ts";
import type { RpcRouter } from "./procedure.ts";
import {
  RpcServer,
  type RpcHttpContextLike,
  type RpcHttpMiddleware,
  type RpcServerOptions,
} from "./server.ts";

const RPC_OPTIONS = createToken<RpcModuleOptions>("sunx:rpc:options");
const RPC_BASE_MODULE = defineModule({ name: "RpcModule" });

/** `RpcModule.forRoot()` 配置项（`logger`、`events`、`moduleRef` 由 Core 容器自动注入）。 */
export type RpcModuleOptions<TRouter extends RpcRouter<any> = RpcRouter<any>> = Omit<
  RpcServerOptions<TRouter>,
  "events" | "moduleRef"
> & {
  /** 可选附加导入模块，使其导出的 Provider 可在 `ctx.scope` 中解析。 */
  readonly imports?: readonly ModuleInput[];
};

/** `RpcModule.forRootAsync()` 异步配置项。 */
export type RpcModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<RpcModuleOptions, "imports">, D>;

/**
 * 可直接传入 `HttpModule.forRoot({ middleware: [RpcMiddleware] })` 或 `app.use(app.get(RpcMiddleware))`
 * 的 DI 托管 HTTP 中间件，自动委托给同容器内的 `RpcServer`。
 */
@Injectable(RpcServer)
export class RpcMiddleware implements RpcHttpMiddleware {
  readonly pathPrefix?: string;
  readonly #handler: RpcHttpMiddleware;

  constructor(server: RpcServer) {
    this.#handler = server.middleware();
    if (this.#handler.pathPrefix !== undefined) this.pathPrefix = this.#handler.pathPrefix;
  }

  handle(ctx: RpcHttpContextLike, next: () => Promise<Response>): Promise<Response> {
    return this.#handler.handle(ctx, next);
  }
}

function createRpcServerProvider(ownerModule: () => DynamicModule) {
  return {
    provide: RpcServer,
    inject: [RPC_OPTIONS, LOGGER, EVENT_BUS, MODULES],
    useFactory: (
      options: RpcModuleOptions,
      logger: Logger,
      events: EventBus,
      modules: ModuleRegistry,
    ) => {
      if (typeof options !== "object" || options === null || Array.isArray(options)) {
        throw new RpcConfigurationError("RpcModule options must be a plain object.");
      }
      return new RpcServer({
        ...options,
        logger: options.logger ?? logger,
        events,
        moduleRef: modules.module(ownerModule()),
      });
    },
  };
}

/**
 * 将 `RpcServer` 与 `RpcMiddleware` 作为标准 `@sunxjs/core` Provider 注册进应用图：
 * - 自动接入 Core `LOGGER`、`EVENT_BUS`、`MODULES`（支持每请求 `ctx.scope` 解析导入模块中的服务）；
 * - 应用 `stop()` / `close()` 时自动排空活跃 RPC 调用与 SSE 流。
 */
export class RpcModule {
  static forRoot<TRouter extends RpcRouter<any>>(
    options: RpcModuleOptions<TRouter>,
  ): DynamicModule {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new RpcConfigurationError("RpcModule.forRoot() options must be a plain object.");
    }
    const dynamicModule: DynamicModule = {
      module: RPC_BASE_MODULE,
      rootToken: RpcServer,
      imports: [...(options.imports ?? [])],
      providers: [
        { provide: RPC_OPTIONS, useValue: options },
        createRpcServerProvider(() => dynamicModule),
        RpcMiddleware,
      ],
      exports: [RpcServer, RpcMiddleware],
    };
    return dynamicModule;
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: RpcModuleAsyncOptions<D>,
  ): DynamicModule {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new RpcConfigurationError("RpcModule.forRootAsync() requires a useFactory function.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() inject must be an array.");
    }
    const dynamicModule: DynamicModule = {
      module: RPC_BASE_MODULE,
      rootToken: RpcServer,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: RPC_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...deps: unknown[]) =>
            await options.useFactory(...(deps as ResolvedDependencies<D>)),
        },
        createRpcServerProvider(() => dynamicModule),
        RpcMiddleware,
      ],
      exports: [RpcServer, RpcMiddleware],
    };
    return dynamicModule;
  }
}
