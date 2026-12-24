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
import type { RpcHttpContextLike, RpcHttpMiddleware } from "../server/types.ts";
import { ConnectServer, type ConnectServerOptions } from "./handler/index.ts";
import { isArray, isBoolean, isFunc } from "@sunxjs/core/internal";

const CONNECT_OPTIONS = createToken<ConnectModuleOptions>("sunx:rpc:connect:options");
const CONNECT_BASE_MODULE = defineModule({ name: "ConnectModule" });
const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

export type ConnectModuleOptions = Omit<ConnectServerOptions, "events" | "moduleRef"> & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
  /** 可选附加导入模块，使其导出的 Provider 可在 `ctx.scope` 中解析。 */
  readonly imports?: readonly ModuleInput[];
};

export type ConnectModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<ConnectModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
    /** 是否允许 `@sunxjs/http` 自动挂载 `ConnectMiddleware`（默认 `true`）。 */
    readonly autoMount?: boolean;
  };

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
    if (server.autoMount === false) {
      Object.defineProperty(this, AUTO_MIDDLEWARE, {
        value: { enabled: false, order: 200 },
        enumerable: false,
      });
    }
  }

  handle(ctx: RpcHttpContextLike, next: () => Promise<Response>): Promise<Response> {
    return this.#handler.handle(ctx, next);
  }
}

Object.defineProperty(ConnectMiddleware, AUTO_MIDDLEWARE, {
  value: { enabled: true, order: 200 },
  enumerable: false,
});

function assertBooleanOption(value: unknown, label: string): void {
  if (value !== undefined && !isBoolean(value)) {
    throw new RpcConfigurationError(`${label} must be a boolean.`);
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
      if (typeof options !== "object" || options === null || isArray(options)) {
        throw new RpcConfigurationError("ConnectModule options must be a plain object.");
      }
      assertBooleanOption(options.global, "ConnectModule global");
      assertBooleanOption(options.autoMount, "ConnectModule autoMount");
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
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new RpcConfigurationError("ConnectModule.forRoot() options must be a plain object.");
    }
    assertBooleanOption(options.global, "ConnectModule.forRoot() global");
    assertBooleanOption(options.autoMount, "ConnectModule.forRoot() autoMount");
    const dynamicModule: DynamicModule = {
      module: CONNECT_BASE_MODULE,
      rootToken: ConnectServer,
      ...(options.global === true ? { global: true } : {}),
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
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new RpcConfigurationError("ConnectModule.forRootAsync() options must be an object.");
    }
    if (!isFunc(options.useFactory)) {
      throw new RpcConfigurationError(
        "ConnectModule.forRootAsync() requires a useFactory function.",
      );
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new RpcConfigurationError("ConnectModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new RpcConfigurationError("ConnectModule.forRootAsync() inject must be an array.");
    }
    assertBooleanOption(options.global, "ConnectModule.forRootAsync() global");
    assertBooleanOption(options.autoMount, "ConnectModule.forRootAsync() autoMount");
    const dynamicModule: DynamicModule = {
      module: CONNECT_BASE_MODULE,
      rootToken: ConnectServer,
      ...(options.global === true ? { global: true } : {}),
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: CONNECT_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...deps: unknown[]) => {
            const resolved = await options.useFactory(...(deps as ResolvedDependencies<D>));
            if (typeof resolved !== "object" || resolved === null || isArray(resolved)) {
              return resolved;
            }
            return options.autoMount !== undefined && resolved.autoMount === undefined
              ? { ...resolved, autoMount: options.autoMount }
              : resolved;
          },
        },
        createConnectServerProvider(() => dynamicModule),
        ConnectMiddleware,
      ],
      exports: [ConnectServer, ConnectMiddleware],
    };
    return dynamicModule;
  }
}
