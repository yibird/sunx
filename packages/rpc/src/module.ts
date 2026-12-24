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
import { RpcServer } from "./server/index.ts";
import {
  type RpcHttpContextLike,
  type RpcHttpMiddleware,
  type RpcServerOptions,
} from "./server/types.ts";
import { isArray, isBoolean, isFunc } from "@sunxjs/core/internal";

const RPC_OPTIONS = createToken<RpcModuleOptions>("sunx:rpc:options");
const RPC_BASE_MODULE = defineModule({ name: "RpcModule" });
const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

/** `RpcModule.forRoot()` 配置项（`logger`、`events`、`moduleRef` 由 Core 容器自动注入）。 */
export type RpcModuleOptions<TRouter extends RpcRouter<any> = RpcRouter<any>> = Omit<
  RpcServerOptions<TRouter>,
  "events" | "moduleRef"
> & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
  /** 可选附加导入模块，使其导出的 Provider 可在 `ctx.scope` 中解析。 */
  readonly imports?: readonly ModuleInput[];
};

/** `RpcModule.forRootAsync()` 异步配置项。 */
export type RpcModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<RpcModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
    /** 是否允许 `@sunxjs/http` 自动挂载 `RpcMiddleware`（默认 `true`）。 */
    readonly autoMount?: boolean;
  };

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

Object.defineProperty(RpcMiddleware, AUTO_MIDDLEWARE, {
  value: { enabled: true, order: 200 },
  enumerable: false,
});

function assertBooleanOption(value: unknown, label: string): void {
  if (value !== undefined && !isBoolean(value)) {
    throw new RpcConfigurationError(`${label} must be a boolean.`);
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
      if (typeof options !== "object" || options === null || isArray(options)) {
        throw new RpcConfigurationError("RpcModule options must be a plain object.");
      }
      assertBooleanOption(options.global, "RpcModule global");
      assertBooleanOption(options.autoMount, "RpcModule autoMount");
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
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new RpcConfigurationError("RpcModule.forRoot() options must be a plain object.");
    }
    assertBooleanOption(options.global, "RpcModule.forRoot() global");
    assertBooleanOption(options.autoMount, "RpcModule.forRoot() autoMount");
    const dynamicModule: DynamicModule = {
      module: RPC_BASE_MODULE,
      rootToken: RpcServer,
      ...(options.global === true ? { global: true } : {}),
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
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() options must be an object.");
    }
    if (!isFunc(options.useFactory)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() requires a useFactory function.");
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new RpcConfigurationError("RpcModule.forRootAsync() inject must be an array.");
    }
    assertBooleanOption(options.global, "RpcModule.forRootAsync() global");
    assertBooleanOption(options.autoMount, "RpcModule.forRootAsync() autoMount");
    const dynamicModule: DynamicModule = {
      module: RPC_BASE_MODULE,
      rootToken: RpcServer,
      ...(options.global === true ? { global: true } : {}),
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: RPC_OPTIONS,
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
        createRpcServerProvider(() => dynamicModule),
        RpcMiddleware,
      ],
      exports: [RpcServer, RpcMiddleware],
    };
    return dynamicModule;
  }
}
