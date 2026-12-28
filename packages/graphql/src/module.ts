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
import { GraphQLSchemaHost } from "./server/schema-host.ts";
import { GraphQLServer } from "./server/index.ts";
import {
  assertValidResolversOption,
  type GraphQLHttpContextLike,
  type GraphQLHttpMiddleware,
  type GraphQLServerOptions,
} from "./server/options.ts";
import { isArray, isBoolean, isFunc } from "@sunxjs/core/internal";

/** `GraphQLModule` 配置项 DI Token。 */
export const GRAPHQL_OPTIONS = createToken<GraphQLModuleOptions>("sunx:graphql:options");

const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

export type GraphQLModuleOptions = GraphQLServerOptions;

export type GraphQLModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<GraphQLModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
    /** 是否允许 `@sunxjs/http` 自动挂载 `GraphQLMiddleware`（默认 `true`）。 */
    readonly autoMount?: boolean;
    readonly imports?: readonly ModuleInput[];
  };

/**
 * 可直接传入 `HttpModule.forRoot({ middleware: [GraphQLMiddleware] })`
 * 的 DI 托管 HTTP 中间件。
 */
@Injectable(GraphQLServer)
export class GraphQLMiddleware implements GraphQLHttpMiddleware {
  readonly pathPrefix: string;
  readonly #handler: GraphQLHttpMiddleware;

  constructor(server: GraphQLServer) {
    this.pathPrefix = server.path;
    this.#handler = server.middleware();
    if (server.autoMount === false) {
      Object.defineProperty(this, AUTO_MIDDLEWARE, {
        value: { enabled: false, order: 200 },
        enumerable: false,
      });
    }
  }

  handle(ctx: GraphQLHttpContextLike, next: () => Promise<Response>): Promise<Response> {
    return this.#handler.handle(ctx, next);
  }
}

Object.defineProperty(GraphQLMiddleware, AUTO_MIDDLEWARE, {
  value: { enabled: true, order: 200 },
  enumerable: false,
});

function assertBooleanOption(value: unknown, label: string): void {
  if (value !== undefined && !isBoolean(value)) {
    throw new GraphQLConfigurationError(`${label} must be a boolean.`);
  }
}

const GRAPHQL_BASE_MODULE = defineModule({ name: "GraphQLModule" });

function buildDynamicModule(
  imports: readonly ModuleInput[] | undefined,
  global: boolean,
  optionsProvider: ProviderLike,
): DynamicModule {
  return {
    module: GRAPHQL_BASE_MODULE,
    rootToken: GraphQLServer,
    ...(global ? { global: true } : {}),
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
        ) => {
          if (!options || typeof options !== "object" || isArray(options)) {
            throw new GraphQLConfigurationError("GraphQLModule options must be a plain object.");
          }
          assertBooleanOption(options.global, "GraphQLModule global");
          assertBooleanOption(options.autoMount, "GraphQLModule autoMount");
          return new GraphQLServer(
            options,
            modules,
            schemaHost,
            packageLogger(logger, "graphql"),
            eventBus,
          );
        },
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
    if (!options || typeof options !== "object" || isArray(options)) {
      throw new GraphQLConfigurationError(
        "GraphQLModule.forRoot() options must be a plain object.",
      );
    }
    assertBooleanOption(options.global, "GraphQLModule.forRoot() global");
    assertBooleanOption(options.autoMount, "GraphQLModule.forRoot() autoMount");
    assertValidResolversOption(options.resolvers);
    return buildDynamicModule(options.imports, options.global === true, {
      provide: GRAPHQL_OPTIONS,
      useValue: options,
    });
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: GraphQLModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!options || typeof options !== "object" || isArray(options)) {
      throw new GraphQLConfigurationError(
        "GraphQLModule.forRootAsync() options must be a plain object.",
      );
    }
    if (!isFunc(options.useFactory)) {
      throw new GraphQLConfigurationError(
        "GraphQLModule.forRootAsync() requires a useFactory function.",
      );
    }
    assertBooleanOption(options.global, "GraphQLModule.forRootAsync() global");
    assertBooleanOption(options.autoMount, "GraphQLModule.forRootAsync() autoMount");
    return buildDynamicModule(options.imports, options.global === true, {
      provide: GRAPHQL_OPTIONS,
      inject: (options.inject ?? []) as readonly ProviderDependency[],
      useFactory: async (...deps: unknown[]) => {
        const resolved = await options.useFactory(...(deps as ResolvedDependencies<D>));
        if (!resolved || typeof resolved !== "object" || isArray(resolved)) {
          return resolved;
        }
        return options.autoMount !== undefined && resolved.autoMount === undefined
          ? { ...resolved, autoMount: options.autoMount }
          : resolved;
      },
    });
  }
}
