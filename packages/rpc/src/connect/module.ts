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
import { RpcConfigurationError } from "../errors.ts";
import type { RpcHttpContextLike, RpcHttpMiddleware } from "../server.ts";
import { ConnectServer, type ConnectServerOptions } from "./handler.ts";

const CONNECT_OPTIONS = createToken<ConnectModuleOptions>("sunx:rpc:connect:options");
const CONNECT_BASE_MODULE = defineModule({ name: "ConnectModule" });

export type ConnectModuleOptions = Omit<ConnectServerOptions, "events" | "moduleRef"> & {
  /** 可选附加导入模块，使其导出的 Provider 可在 `ctx.scope` 中解析。 */
  readonly imports?: readonly ModuleInput[];
};

export type ConnectModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<ConnectModuleOptions, "imports">, D>;

/**
 * 可直接放入 `HttpModule.forRoot({ middleware: [ConnectMiddleware] })` 的 DI 托管 Connect/gRPC-Web 中间件。
 */
@Injectable(ConnectServer)
export class ConnectMiddleware implements RpcHttpMiddleware {
  readonly pathPrefix?: string;
  readonly #handler: RpcHttpMiddleware;

  constructor(server: ConnectServer) {
    this.#handler = server.middleware();
    if (this.#handler.pathPrefix !== undefined) this.pathPrefix = this.#handler.pathPrefix;
  }

  handle(ctx: RpcHttpContextLike, next: () => Promise<Response>): Promise<Response> {
    return this.#handler.handle(ctx, next);
  }
}

function createConnectServerProvider(ownerModule: () => DynamicModule) {
  return {
    provide: ConnectServer,
    inject: [CONNECT_OPTIONS, LOGGER, EVENT_BUS, MODULES],
    useFactory: (
      options: ConnectModuleOptions,
      logger: Logger,
      events: EventBus,
      modules: ModuleRegistry,
    ) => {
      if (typeof options !== "object" || options === null || Array.isArray(options)) {
        throw new RpcConfigurationError("ConnectModule options must be a plain object.");
      }
      return new ConnectServer({
        ...options,
        logger: options.logger ?? logger,
        events,
        moduleRef: modules.module(ownerModule()),
      });
    },
  };
}

/**
 * 将 Connect & gRPC-Web 服务注册到 `@sunxjs/core` DI 容器：
 * - 自动注入 Core `LOGGER`、`EVENT_BUS`、`MODULES`；
 * - 导出 `ConnectServer` 与可直接传入 `HttpModule.forRoot({ middleware: [ConnectMiddleware] })` 的 `ConnectMiddleware`；
 * - 停机时自动排空活跃调用与流。
 */
export class ConnectModule {
  static forRoot(options: ConnectModuleOptions): DynamicModule {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new RpcConfigurationError("ConnectModule.forRoot() options must be a plain object.");
    }
    const dynamicModule: DynamicModule = {
      module: CONNECT_BASE_MODULE,
      rootToken: ConnectServer,
      imports: [...(options.imports ?? [])],
      providers: [
        { provide: CONNECT_OPTIONS, useValue: options },
        createConnectServerProvider(() => dynamicModule),
        ConnectMiddleware,
      ],
      exports: [ConnectServer, ConnectMiddleware],
    };
    return dynamicModule;
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: ConnectModuleAsyncOptions<D>,
  ): DynamicModule {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new RpcConfigurationError("ConnectModule.forRootAsync() options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new RpcConfigurationError(
        "ConnectModule.forRootAsync() requires a useFactory function.",
      );
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new RpcConfigurationError("ConnectModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new RpcConfigurationError("ConnectModule.forRootAsync() inject must be an array.");
    }
    const dynamicModule: DynamicModule = {
      module: CONNECT_BASE_MODULE,
      rootToken: ConnectServer,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: CONNECT_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...deps: unknown[]) =>
            await options.useFactory(...(deps as ResolvedDependencies<D>)),
        },
        createConnectServerProvider(() => dynamicModule),
        ConnectMiddleware,
      ],
      exports: [ConnectServer, ConnectMiddleware],
    };
    return dynamicModule;
  }
}
