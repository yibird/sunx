import {
  createToken,
  defineModule,
  EVENT_BUS,
  Injectable,
  LOGGER,
  MODULES,
  packageLogger,
  type AsyncModuleConfig,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ModuleInput,
  type ModuleRegistry,
  type ProviderDependency,
  type ProviderLike,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { GraphQLConfigurationError } from "./errors.ts";
import {
  GraphQLSchemaHost,
  GraphQLServer,
  type GraphQLHttpContextLike,
  type GraphQLHttpMiddleware,
  type GraphQLServerOptions,
} from "./server.ts";

/** `GraphQLModule` 配置项 DI Token。 */
export const GRAPHQL_OPTIONS = createToken<GraphQLModuleOptions>("sunx:graphql:options");

export type GraphQLModuleOptions = GraphQLServerOptions;

export type GraphQLModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<GraphQLModuleOptions, "imports">, D> & {
    readonly imports?: readonly ModuleInput[];
  };

/**
 * 可直接传入 `HttpModule.forRoot({ middleware: [GraphQLMiddleware] })`
 * 的 DI 托管 HTTP 中间件。
 */
@Injectable(GraphQLServer)
export class GraphQLMiddleware implements GraphQLHttpMiddleware {
  readonly #handler: GraphQLHttpMiddleware;

  constructor(server: GraphQLServer) {
    this.#handler = server.middleware();
  }

  handle(ctx: GraphQLHttpContextLike, next: () => Promise<Response>): Promise<Response> {
    return this.#handler.handle(ctx, next);
  }
}

const GRAPHQL_BASE_MODULE = defineModule({ name: "GraphQLModule" });

function buildDynamicModule(
  imports: readonly ModuleInput[] | undefined,
  optionsProvider: ProviderLike,
): DynamicModule {
  return {
    module: GRAPHQL_BASE_MODULE,
    rootToken: GraphQLServer,
    ...(imports ? { imports: [...imports] } : {}),
    providers: [
      optionsProvider,
      {
        provide: GraphQLSchemaHost,
        useFactory: () => new GraphQLSchemaHost(),
      },
      {
        provide: GraphQLServer,
        inject: [GRAPHQL_OPTIONS, MODULES, GraphQLSchemaHost, LOGGER, EVENT_BUS] as const,
        useFactory: (
          options: GraphQLModuleOptions,
          modules: ModuleRegistry,
          schemaHost: GraphQLSchemaHost,
          logger: Logger,
          eventBus: EventBus,
        ) =>
          new GraphQLServer(
            options,
            modules,
            schemaHost,
            packageLogger(logger, "graphql"),
            eventBus,
          ),
      },
      GraphQLMiddleware,
    ],
    exports: [GRAPHQL_OPTIONS, GraphQLSchemaHost, GraphQLServer, GraphQLMiddleware],
  };
}

/**
 * `@sunxjs/core` 的 GraphQL 集成模块。
 * - 支持 Code-First 与 Schema-First（`typeDefs` / `typePaths`）；
 * - 启动期自动发现全应用 `@Resolver()` 并编译/校验 Schema；
 * - 导出 `GraphQLSchemaHost`、`GraphQLServer`、`GraphQLMiddleware` 与 `GRAPHQL_OPTIONS`。
 */
export class GraphQLModule {
  static forRoot(options: GraphQLModuleOptions = {}): DynamicModule {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new GraphQLConfigurationError(
        "GraphQLModule.forRoot() options must be a plain object.",
      );
    }
    return buildDynamicModule(options.imports, {
      provide: GRAPHQL_OPTIONS,
      useValue: options,
    });
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: GraphQLModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new GraphQLConfigurationError(
        "GraphQLModule.forRootAsync() options must be a plain object.",
      );
    }
    if (typeof options.useFactory !== "function") {
      throw new GraphQLConfigurationError(
        "GraphQLModule.forRootAsync() requires a useFactory function.",
      );
    }
    return buildDynamicModule(options.imports, {
      provide: GRAPHQL_OPTIONS,
      inject: (options.inject ?? []) as readonly ProviderDependency[],
      useFactory: async (...deps: unknown[]) =>
        await options.useFactory(...(deps as ResolvedDependencies<D>)),
    });
  }
}
