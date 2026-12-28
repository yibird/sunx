import { errorMessage, isBoolean } from "@sunxjs/core/internal";
import type { EventBus, Logger, ModuleRegistry, OnModuleDestroy, OnModuleInit } from "@sunxjs/core";
import type {
  DocumentNode,
  ExecutionResult,
  GraphQLError,
  GraphQLSchema,
  ValidationRule,
} from "graphql";
import { createGraphQLContext, type GraphQLContext } from "../context.ts";
import {
  formatGraphQLError,
  GraphQLConfigurationError,
  GraphQLProtocolError,
  type FormatErrorOptions,
} from "../errors.ts";
import { GRAPHQL_EVENTS } from "../events.ts";
import {
  createGraphQLSseResponse,
  negotiateResponseContentType,
  parseGraphQLHttpRequest,
  renderGraphiQLResponse,
  wantsEventStream,
  wantsGraphiQL,
  type GraphiQLOptions,
} from "../http-transport.ts";
import { complexityLimit, depthLimit, noIntrospection, parseBodySize } from "../limits.ts";
import { DocumentCache } from "../document-cache.ts";
import { getResolverClassMetadata } from "../metadata/registry.ts";
import { buildGraphQLSchema, loadGraphQL } from "../schema-builder/index.ts";
import { createGraphQLWsHandler, type GraphQLWsHandler } from "../ws-transport.ts";
import {
  assertValidResolversOption,
  type GraphQLHttpMiddleware,
  type GraphQLServerOptions,
  normalizePath,
} from "./options.ts";
import { safeEmit, safeLog } from "./diagnostics.ts";
import { detectOperationType } from "./operation.ts";
import { GraphQLSchemaHost } from "./schema-host.ts";

/**
 * `@sunxjs/graphql` 核心运行时：
 * - 在 `onApplicationBootstrap` 编译并校验 Schema；
 * - 维护 O(1) LRU 文档缓存、深度/复杂度/token 限制与错误格式化；
 * - 提供原生 `handle(request)`、`@sunxjs/http` 中间件与可选 `graphql-ws` WebSocket 处理器。
 */
export class GraphQLServer implements OnModuleInit, OnModuleDestroy {
  readonly path: string;
  readonly autoMount: boolean;
  readonly schemaHost: GraphQLSchemaHost;
  readonly #options: GraphQLServerOptions;
  readonly #modules: ModuleRegistry;
  readonly #logger: Logger | undefined;
  readonly #eventBus: EventBus | undefined;
  readonly #maxBodyBytes: number;
  readonly #maxTokens: number;
  readonly #docCache: DocumentCache;
  readonly #isProd: boolean;
  readonly #introspectionEnabled: boolean;
  readonly #graphiqlEnabled: boolean;
  readonly #graphiqlOptions: GraphiQLOptions;
  readonly #formatErrorOptions: FormatErrorOptions;

  #graphql: typeof import("graphql") | undefined;
  #schema: GraphQLSchema | undefined;
  #validationRules: readonly ValidationRule[] = [];
  #wsHandler: GraphQLWsHandler | undefined;
  #initPromise: Promise<void> | undefined;

  constructor(
    options: GraphQLServerOptions,
    modules: ModuleRegistry,
    schemaHost: GraphQLSchemaHost,
    logger?: Logger,
    eventBus?: EventBus,
  ) {
    if (options.autoMount !== undefined && !isBoolean(options.autoMount)) {
      throw new GraphQLConfigurationError("GraphQLServer autoMount must be a boolean.");
    }
    assertValidResolversOption(options.resolvers);
    this.#options = options;
    this.#modules = modules;
    this.schemaHost = schemaHost;
    this.#logger = logger;
    this.#eventBus = eventBus;
    this.path = normalizePath(options.path);
    this.autoMount = options.autoMount ?? true;
    this.#maxBodyBytes = parseBodySize(options.maxBodySize, 1024 * 1024);

    const maxTokens = options.maxTokens ?? 10_000;
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new GraphQLConfigurationError("maxTokens must be a positive integer.");
    }
    this.#maxTokens = maxTokens;
    this.#docCache = new DocumentCache(options.documentCacheSize ?? 1000);
    this.#isProd = process.env.NODE_ENV === "production";
    this.#introspectionEnabled = options.introspection ?? !this.#isProd;
    this.#graphiqlEnabled =
      options.graphiql === undefined ? !this.#isProd : options.graphiql !== false;
    this.#graphiqlOptions =
      options.graphiql && typeof options.graphiql === "object" ? options.graphiql : {};
    this.#formatErrorOptions = {
      maskErrors: options.maskErrors ?? this.#isProd,
      errorMapper: options.errorMapper,
      onUnhandledError: options.onUnhandledError,
      formatError: options.formatError,
    };
  }

  /** LRU 文档缓存统计信息（用于观测与测试）。 */
  get documentCacheStats() {
    return this.#docCache.stats;
  }

  async onModuleInit(): Promise<void> {
    await this.ensureInitialized();
  }

  onModuleDestroy(): void {
    this.#docCache.clear();
  }

  async ensureInitialized(): Promise<void> {
    if (this.#schema) return;
    if (!this.#initPromise) {
      this.#initPromise = this.#bootstrap();
    }
    await this.#initPromise;
  }

  async #bootstrap(): Promise<void> {
    const startedAt = Date.now();
    const graphql = await loadGraphQL(this.#logger);
    this.#graphql = graphql;

    const resolverInstances: Array<{ ctor: Function; instance: object }> = [];
    const seenCtors = new Set<Function>();

    const resolveProvider = (ctor: Function): unknown => {
      for (const desc of this.#modules.classProviders()) {
        if (desc.ctor === ctor) {
          return this.#modules.module(desc.module).get(desc.token);
        }
      }
      return undefined;
    };

    if (this.#options.resolverClasses && this.#options.resolverClasses.length > 0) {
      for (const ctor of this.#options.resolverClasses) {
        if (seenCtors.has(ctor)) continue;
        seenCtors.add(ctor);
        const resolved = resolveProvider(ctor);
        resolverInstances.push({
          ctor,
          instance: (resolved ?? new ctor()) as object,
        });
      }
    } else {
      for (const desc of this.#modules.classProviders()) {
        if (!getResolverClassMetadata(desc.ctor) || seenCtors.has(desc.ctor)) continue;
        seenCtors.add(desc.ctor);
        const instance = this.#modules.module(desc.module).get(desc.token);
        if (instance && typeof instance === "object") {
          resolverInstances.push({ ctor: desc.ctor, instance: instance as object });
        }
      }
    }

    const mode: "code-first" | "schema-first" =
      this.#options.typeDefs !== undefined ||
      (this.#options.typePaths !== undefined && this.#options.typePaths.length > 0)
        ? "schema-first"
        : "code-first";

    const schema = await buildGraphQLSchema(graphql, {
      mode,
      typeDefs: this.#options.typeDefs,
      typePaths: this.#options.typePaths,
      resolvers: this.#options.resolvers,
      resolverInstances,
      autoSchemaFile: this.#options.autoSchemaFile,
      sortSchema: this.#options.sortSchema,
      orphanedTypes: this.#options.orphanedTypes,
      transformSchema: this.#options.transformSchema,
      globalGuards: this.#options.guards,
      globalInterceptors: this.#options.interceptors,
      resolveProvider,
      logger: this.#logger,
    });

    const rules: ValidationRule[] = [...graphql.specifiedRules];
    if (!this.#introspectionEnabled) {
      rules.push(noIntrospection(graphql));
    }
    if (this.#options.maxDepth !== undefined) {
      rules.push(depthLimit(this.#options.maxDepth, graphql));
    }
    if (this.#options.maxComplexity !== undefined) {
      rules.push(complexityLimit(this.#options.maxComplexity, graphql));
    }
    if (this.#options.validationRules) {
      rules.push(...this.#options.validationRules);
    }

    this.#schema = schema;
    this.#validationRules = rules;
    this.schemaHost.attach(graphql, schema);

    const duration = Date.now() - startedAt;
    const typeCount = Object.keys(schema.getTypeMap()).filter((n) => !n.startsWith("__")).length;
    safeLog(() =>
      this.#logger?.debug(`GraphQL schema built (${mode}) at "${this.path}".`, {
        event: GRAPHQL_EVENTS.SchemaBuilt,
        mode,
        path: this.path,
        typeCount,
        resolverCount: resolverInstances.length,
        duration,
      }),
    );
    safeEmit(this.#eventBus, GRAPHQL_EVENTS.SchemaBuilt, {
      mode,
      path: this.path,
      typeCount,
      resolverCount: resolverInstances.length,
      duration,
      timestamp: Date.now(),
    });
  }

  #parseAndValidate(query: string): {
    readonly document?: DocumentNode;
    readonly errors?: readonly GraphQLError[];
    readonly cached: boolean;
  } {
    const graphql = this.#graphql!;
    const cachedDoc = this.#docCache.get(query);
    if (cachedDoc) {
      return { document: cachedDoc, cached: true };
    }

    let document: DocumentNode;
    try {
      document = graphql.parse(query, { maxTokens: this.#maxTokens });
    } catch (err) {
      const gqlErr =
        err instanceof graphql.GraphQLError ? err : new graphql.GraphQLError(errorMessage(err));
      return { errors: [gqlErr], cached: false };
    }

    const validationErrors = graphql.validate(this.#schema!, document, this.#validationRules);
    if (validationErrors.length > 0) {
      return { errors: validationErrors, cached: false };
    }

    this.#docCache.set(query, document);
    return { document, cached: false };
  }

  async #buildContext(options: {
    readonly req?: Request;
    readonly http?: unknown;
    readonly signal?: AbortSignal;
    readonly connectionParams?: Readonly<Record<string, unknown>>;
  }): Promise<GraphQLContext> {
    const base = createGraphQLContext({
      req: options.req,
      http: options.http,
      signal: options.signal,
      connectionParams: options.connectionParams,
    });
    if (this.#options.context) {
      const extra = await this.#options.context(base);
      if (extra && typeof extra === "object") {
        Object.assign(base, extra);
      }
    }
    return base;
  }

  #formatResult(result: ExecutionResult): ExecutionResult {
    if (!result.errors || result.errors.length === 0) return result;
    return {
      ...result,
      errors: result.errors.map(
        (e) => formatGraphQLError(e, this.#formatErrorOptions) as unknown as GraphQLError,
      ),
    };
  }

  /**
   * 进程内直接执行一条 GraphQL 操作（适合单元测试与内部调用）。
   */
  async execute(input: {
    readonly query: string;
    readonly variables?: Record<string, unknown>;
    readonly operationName?: string;
    readonly context?: GraphQLContext;
    readonly signal?: AbortSignal;
  }): Promise<ExecutionResult> {
    await this.ensureInitialized();
    const graphql = this.#graphql!;
    const startedAt = Date.now();
    const parsed = this.#parseAndValidate(input.query);
    if (parsed.errors && parsed.errors.length > 0) {
      return {
        errors: parsed.errors.map(
          (e) => formatGraphQLError(e, this.#formatErrorOptions) as unknown as GraphQLError,
        ),
      };
    }

    const opType = detectOperationType(parsed.document!, input.operationName);
    safeEmit(this.#eventBus, GRAPHQL_EVENTS.OperationStarted, {
      operationName: input.operationName,
      operationType: opType,
      transport: "internal",
      cached: parsed.cached,
      timestamp: startedAt,
    });

    const ctx = input.context ?? (await this.#buildContext({ signal: input.signal }));
    const raw = await graphql.execute({
      schema: this.#schema!,
      document: parsed.document!,
      contextValue: ctx,
      variableValues: input.variables,
      operationName: input.operationName,
    });
    const formatted = this.#formatResult(raw);

    safeEmit(this.#eventBus, GRAPHQL_EVENTS.OperationCompleted, {
      operationName: input.operationName,
      operationType: opType,
      transport: "internal",
      duration: Date.now() - startedAt,
      errorCount: formatted.errors?.length ?? 0,
      cached: parsed.cached,
      timestamp: Date.now(),
    });
    return formatted;
  }

  /**
   * 判断请求路径是否命中 GraphQL 端点（精确匹配 `path` 或 `path/`）。
   */
  matchesPath(pathname: string): boolean {
    return pathname === this.path || pathname === `${this.path}/`;
  }

  /**
   * 处理单个 Web `Request`（GraphQL over HTTP + SSE 订阅 + GraphiQL IDE）。
   */
  async handle(request: Request, httpContext?: unknown): Promise<Response> {
    await this.ensureInitialized();
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { allow: "GET, POST, OPTIONS" },
      });
    }

    if (method !== "GET" && method !== "POST") {
      return new Response(
        JSON.stringify({
          errors: [
            {
              message: `Method ${method} not allowed.`,
              extensions: { code: "METHOD_NOT_ALLOWED" },
            },
          ],
        }),
        {
          status: 405,
          headers: {
            allow: "GET, POST, OPTIONS",
            "content-type": "application/json; charset=utf-8",
          },
        },
      );
    }

    if (this.#graphiqlEnabled && wantsGraphiQL(request)) {
      return renderGraphiQLResponse(this.path, this.#graphiqlOptions);
    }

    const { contentType, isGraphQLResponseJson } = negotiateResponseContentType(request);
    const jsonError = (message: string, code: string, status: number): Response =>
      new Response(JSON.stringify({ errors: [{ message, extensions: { code } }] }), {
        status,
        headers: { "content-type": contentType },
      });

    let reqData;
    try {
      reqData = await parseGraphQLHttpRequest(request, this.#maxBodyBytes);
    } catch (error) {
      if (error instanceof GraphQLProtocolError) {
        return jsonError(error.message, error.code, error.status);
      }
      return jsonError("Bad request", "BAD_REQUEST", 400);
    }

    const startedAt = Date.now();
    const parsed = this.#parseAndValidate(reqData.query);
    if (parsed.errors && parsed.errors.length > 0) {
      const formattedErrors = parsed.errors.map((e) =>
        formatGraphQLError(e, this.#formatErrorOptions),
      );
      return new Response(JSON.stringify({ errors: formattedErrors }), {
        status: isGraphQLResponseJson ? 400 : 200,
        headers: { "content-type": contentType },
      });
    }

    const opType = detectOperationType(parsed.document!, reqData.operationName);
    if (method === "GET" && opType === "mutation") {
      return new Response(
        JSON.stringify({
          errors: [
            {
              message: "Mutations are not allowed over HTTP GET. Use POST instead.",
              extensions: { code: "METHOD_NOT_ALLOWED" },
            },
          ],
        }),
        {
          status: 405,
          headers: {
            allow: "POST",
            "content-type": contentType,
          },
        },
      );
    }

    const graphql = this.#graphql!;
    const context = await this.#buildContext({
      req: request,
      http: httpContext,
      signal: request.signal,
    });

    // SSE 订阅流（graphql-sse 格式）
    if (opType === "subscription" || wantsEventStream(request)) {
      safeEmit(this.#eventBus, GRAPHQL_EVENTS.SubscriptionStarted, {
        operationName: reqData.operationName,
        transport: "sse",
        timestamp: startedAt,
      });

      const subResult = await graphql.subscribe({
        schema: this.#schema!,
        document: parsed.document!,
        contextValue: context,
        variableValues: reqData.variables,
        operationName: reqData.operationName,
      });

      if (Symbol.asyncIterator in subResult) {
        return createGraphQLSseResponse(
          subResult as AsyncIterable<ExecutionResult>,
          request.signal,
          (eventCount) => {
            safeEmit(this.#eventBus, GRAPHQL_EVENTS.SubscriptionCompleted, {
              operationName: reqData.operationName,
              transport: "sse",
              duration: Date.now() - startedAt,
              eventCount,
              timestamp: Date.now(),
            });
          },
        );
      }

      const formatted = this.#formatResult(subResult as ExecutionResult);
      return new Response(JSON.stringify(formatted), {
        status: isGraphQLResponseJson && formatted.errors?.length ? 400 : 200,
        headers: { "content-type": contentType },
      });
    }

    safeEmit(this.#eventBus, GRAPHQL_EVENTS.OperationStarted, {
      operationName: reqData.operationName,
      operationType: opType,
      transport: "http",
      cached: parsed.cached,
      timestamp: startedAt,
    });

    try {
      const raw = await graphql.execute({
        schema: this.#schema!,
        document: parsed.document!,
        contextValue: context,
        variableValues: reqData.variables,
        operationName: reqData.operationName,
      });
      const formatted = this.#formatResult(raw);

      safeEmit(this.#eventBus, GRAPHQL_EVENTS.OperationCompleted, {
        operationName: reqData.operationName,
        operationType: opType,
        transport: "http",
        duration: Date.now() - startedAt,
        errorCount: formatted.errors?.length ?? 0,
        cached: parsed.cached,
        timestamp: Date.now(),
      });

      return new Response(JSON.stringify(formatted), {
        status: 200,
        headers: { "content-type": contentType },
      });
    } catch (error) {
      safeEmit(this.#eventBus, GRAPHQL_EVENTS.OperationFailed, {
        operationName: reqData.operationName,
        operationType: opType,
        transport: "http",
        duration: Date.now() - startedAt,
        reason: errorMessage(error),
        timestamp: Date.now(),
      });
      throw error;
    }
  }

  /** 创建可挂载到 `@sunxjs/http` 的 HTTP 中间件。 */
  middleware(): GraphQLHttpMiddleware {
    return {
      pathPrefix: this.path,
      handle: async (ctx, next) => {
        const pathname = ctx.path ?? new URL(ctx.request.url).pathname;
        if (!this.matchesPath(pathname)) {
          return next();
        }
        return this.handle(ctx.request, ctx);
      },
    };
  }

  /** 创建基于 `graphql-ws` (`graphql-transport-ws`) 的 Bun 原生 WebSocket 处理器。 */
  async websocket(): Promise<GraphQLWsHandler> {
    await this.ensureInitialized();
    if (!this.#wsHandler) {
      this.#wsHandler = await createGraphQLWsHandler({
        graphql: this.#graphql!,
        schema: this.#schema!,
        maxBodyBytes: this.#maxBodyBytes,
        formatErrorOptions: this.#formatErrorOptions,
        createContext: (opts) => this.#buildContext(opts),
        validateDocument: (query) => {
          const res = this.#parseAndValidate(query);
          return { document: res.document, errors: res.errors };
        },
        onConnect: this.#options.onWsConnect,
      });
    }
    return this.#wsHandler;
  }
}
