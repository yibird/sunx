import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  packageLogger,
  type DynamicModule,
  type EventBus,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type OnModuleDestroy,
  type ProviderDependency,
  type ProviderLike,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { PrismaConfigurationError } from "./errors.ts";
import { PRISMA_EVENTS } from "./events.ts";
import { pingPrismaClient } from "./health.ts";
import {
  DEFAULT_PRISMA_NAME,
  getPrismaToken,
  getPrismaTransactionHostToken,
  normalizePrismaName,
} from "./tokens.ts";
import { PrismaTransactionHost, transactionAware, type PrismaClientLike } from "./transaction.ts";

type ClassConstructor<T> = new (...args: never[]) => T;

export interface PrismaCommonOptions {
  /** 客户端名称（默认 `"default"`）。 */
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  /** 启动期是否调用 `client.connect()`，默认 `true`。 */
  readonly autoConnect?: boolean;
  /** 启动期是否执行一次轻量连通性探测（`SELECT 1`），默认 `false`。 */
  readonly verifyConnection?: boolean;
  /** 停机期是否调用 `client.close()`；`target`/`factory` 默认 `true`，外部传入 `client` 默认 `false`。 */
  readonly autoDisconnect?: boolean;
}

export interface PrismaPrebuiltClientOptions<
  TClient extends PrismaClientLike = any,
> extends PrismaCommonOptions {
  /** 已构造的 Prisma 8 客户端实例（由 `postgres()` 或 `sqlite()` 创建）。 */
  readonly client: TClient;
}

export interface PrismaFactoryClientOptions<
  TClient extends PrismaClientLike = any,
> extends PrismaCommonOptions {
  /** 自定义创建 Prisma 8 客户端实例的同步或异步工厂函数。 */
  readonly factory: () => TClient | Promise<TClient>;
}

export interface PrismaPostgresTargetOptions extends PrismaCommonOptions {
  /** 使用 `@prisma/orm-postgres/runtime` 构建客户端。 */
  readonly target: "postgres";
  /** 由 `contractFromJson()` 或 `defineContract()` 产生的 Prisma 8 contract。 */
  readonly contract: unknown;
  readonly url?: string;
  readonly binding?: unknown;
  readonly pg?: unknown;
  readonly password?: string | (() => string | Promise<string>);
  readonly poolOptions?: Readonly<Record<string, unknown>>;
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly collections?: unknown;
  readonly transactionOptions?: Readonly<Record<string, unknown>>;
  /** 透传给 `postgres()` 的其他选项。 */
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface PrismaSqliteTargetOptions extends PrismaCommonOptions {
  /** 使用 `@prisma/orm-sqlite/runtime` 构建客户端。 */
  readonly target: "sqlite";
  /** 由 `contractFromJson()` 或 `defineContract()` 产生的 Prisma 8 contract。 */
  readonly contract: unknown;
  readonly path?: string;
  readonly collections?: unknown;
  readonly transactionOptions?: Readonly<Record<string, unknown>>;
  /** 透传给 `sqlite()` 的其他选项。 */
  readonly config?: Readonly<Record<string, unknown>>;
}

export type PrismaModuleOptions<TClient extends PrismaClientLike = any> =
  | PrismaPrebuiltClientOptions<TClient>
  | PrismaFactoryClientOptions<TClient>
  | PrismaPostgresTargetOptions
  | PrismaSqliteTargetOptions;

export type PrismaModuleFactoryOptions<TClient extends PrismaClientLike = any> =
  | Omit<PrismaPrebuiltClientOptions<TClient>, "name" | "global">
  | Omit<PrismaFactoryClientOptions<TClient>, "name" | "global">
  | Omit<PrismaPostgresTargetOptions, "name" | "global">
  | Omit<PrismaSqliteTargetOptions, "name" | "global">;

/** @deprecated 请优先使用 `PrismaModule.forRootAsync({ useFactory })`。 */
export interface PrismaOptionsFactory {
  createPrismaOptions(
    name: string,
  ): Promise<PrismaModuleFactoryOptions> | PrismaModuleFactoryOptions;
}

export interface PrismaModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> {
  readonly name?: string;
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  readonly imports?: readonly ModuleInput[];
  readonly inject?: D;
  readonly useFactory?: (
    ...dependencies: ResolvedDependencies<D>
  ) => Promise<PrismaModuleFactoryOptions> | PrismaModuleFactoryOptions;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useClass?: ClassConstructor<PrismaOptionsFactory>;
  /** @deprecated 请优先使用统一的 `useFactory` 异步配置。 */
  readonly useExisting?: InjectionToken<PrismaOptionsFactory>;
}

const KNOWN_KEYS = new Set<string>([
  "name",
  "global",
  "autoConnect",
  "verifyConnection",
  "autoDisconnect",
  "client",
  "factory",
  "target",
  "contract",
  "url",
  "binding",
  "pg",
  "password",
  "poolOptions",
  "cursor",
  "path",
  "collections",
  "transactionOptions",
  "config",
]);

function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoUnknownKeys(options: Record<string, unknown>, context: string): void {
  for (const key of Object.keys(options)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new PrismaConfigurationError(`Unknown option "${key}" in ${context}.`);
    }
  }
}

function normalizeGlobalOption(value: unknown, context: string): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean") {
    throw new PrismaConfigurationError(`${context} option "global" must be a boolean.`);
  }
  return value;
}

function validateSource(
  options: Record<string, unknown>,
  context: string,
): "client" | "factory" | "target" {
  const hasClient = options.client !== undefined;
  const hasFactory = options.factory !== undefined;
  const hasTarget = options.target !== undefined;
  const count = (hasClient ? 1 : 0) + (hasFactory ? 1 : 0) + (hasTarget ? 1 : 0);
  if (count !== 1) {
    throw new PrismaConfigurationError(
      `${context} requires exactly one source: "client", "factory", or "target" ("postgres" | "sqlite").`,
    );
  }
  if (hasFactory && typeof options.factory !== "function") {
    throw new PrismaConfigurationError(`${context} "factory" must be a function.`);
  }
  if (hasTarget) {
    if (options.target !== "postgres" && options.target !== "sqlite") {
      throw new PrismaConfigurationError(
        `${context} "target" must be "postgres" or "sqlite", received "${String(options.target)}".`,
      );
    }
    if (!options.contract || typeof options.contract !== "object") {
      throw new PrismaConfigurationError(
        `${context} with target "${options.target}" requires a Prisma 8 "contract" object.`,
      );
    }
    if (options.target === "postgres") {
      const pgSources =
        (options.url !== undefined ? 1 : 0) +
        (options.binding !== undefined ? 1 : 0) +
        (options.pg !== undefined ? 1 : 0);
      if (pgSources > 1) {
        throw new PrismaConfigurationError(
          `${context} target "postgres" accepts at most one of "url", "binding", or "pg".`,
        );
      }
      if (options.path !== undefined) {
        throw new PrismaConfigurationError(
          `${context} option "path" is only valid for target "sqlite".`,
        );
      }
    } else if (
      options.url !== undefined ||
      options.binding !== undefined ||
      options.pg !== undefined ||
      options.poolOptions !== undefined ||
      options.cursor !== undefined ||
      options.password !== undefined
    ) {
      throw new PrismaConfigurationError(
        `${context} Postgres connection options cannot be used with target "sqlite".`,
      );
    }
    return "target";
  }
  return hasClient ? "client" : "factory";
}

function safeEmit(eventBus: EventBus, event: string, payload: Record<string, unknown>): void {
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(event, Object.freeze(payload));
  } catch {
    /* 事件旁路异常隔离 */
  }
}

function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 日志旁路异常隔离 */
  }
}

async function createTargetClient(options: Record<string, unknown>): Promise<{
  client: PrismaClientLike;
  target: "postgres" | "sqlite";
}> {
  const target = options.target as "postgres" | "sqlite";
  if (target === "postgres") {
    let runtimeMod: { default: (opts: Record<string, unknown>) => PrismaClientLike };
    try {
      runtimeMod = (await import("@prisma/orm-postgres/runtime")) as unknown as {
        default: (opts: Record<string, unknown>) => PrismaClientLike;
      };
    } catch (cause) {
      throw new PrismaConfigurationError(
        'Failed to load "@prisma/orm-postgres/runtime". Install "@prisma/orm-postgres" to use target: "postgres".',
        { cause },
      );
    }
    const extra = isPlainObject(options.config)
      ? (options.config as Record<string, unknown>)
      : undefined;
    const clientOpts: Record<string, unknown> = {
      ...extra,
      contract: options.contract,
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.binding === undefined ? {} : { binding: options.binding }),
      ...(options.pg === undefined ? {} : { pg: options.pg }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.poolOptions === undefined ? {} : { poolOptions: options.poolOptions }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.collections === undefined ? {} : { collections: options.collections }),
      ...(options.transactionOptions === undefined
        ? {}
        : { transactionOptions: options.transactionOptions }),
    };
    return { client: runtimeMod.default(clientOpts), target };
  }

  let runtimeMod: { default: (opts: Record<string, unknown>) => PrismaClientLike };
  try {
    runtimeMod = (await import("@prisma/orm-sqlite/runtime")) as unknown as {
      default: (opts: Record<string, unknown>) => PrismaClientLike;
    };
  } catch (cause) {
    throw new PrismaConfigurationError(
      'Failed to load "@prisma/orm-sqlite/runtime". Install "@prisma/orm-sqlite" to use target: "sqlite".',
      { cause },
    );
  }
  const extra = isPlainObject(options.config)
    ? (options.config as Record<string, unknown>)
    : undefined;
  const clientOpts: Record<string, unknown> = {
    ...extra,
    contract: options.contract,
    ...(options.path === undefined ? {} : { path: options.path }),
    ...(options.collections === undefined ? {} : { collections: options.collections }),
    ...(options.transactionOptions === undefined
      ? {}
      : { transactionOptions: options.transactionOptions }),
  };
  return { client: runtimeMod.default(clientOpts), target };
}

function buildPrismaModule(
  connectionName: string,
  isGlobal: boolean,
  optionsProvider: ProviderLike,
  imports: readonly ModuleInput[],
  extraProviders: readonly ProviderLike[],
): DynamicModule {
  const clientToken = getPrismaToken(connectionName);
  const hostToken = getPrismaTransactionHostToken(connectionName);
  const optionsToken = createToken<Record<string, unknown>>(
    `sunx:prisma:options:${connectionName}`,
  );
  const stateToken = createToken<{
    readonly host: PrismaTransactionHost<any>;
    readonly wrappedClient: object;
    readonly rawClient: PrismaClientLike;
    readonly shouldDisconnect: boolean;
    readonly target: string;
  }>(`sunx:prisma:state:${connectionName}`);
  const lifecycleToken = createToken<OnModuleDestroy>(`sunx:prisma:lifecycle:${connectionName}`);

  const normalizedOptionsProvider = {
    ...(optionsProvider as object),
    provide: optionsToken,
  } as ProviderLike;

  const baseModule = defineModule({
    name:
      connectionName === DEFAULT_PRISMA_NAME ? "PrismaModule" : `PrismaModule(${connectionName})`,
  });

  const providers: ProviderLike[] = [
    ...extraProviders,
    normalizedOptionsProvider,
    {
      provide: stateToken,
      inject: [optionsToken, LOGGER, EVENT_BUS] as const,
      useFactory: async (
        rawOpts: Record<string, unknown>,
        rootLogger: Logger,
        eventBus: EventBus,
      ) => {
        const context = `PrismaModule("${connectionName}")`;
        if (!isPlainObject(rawOpts)) {
          throw new PrismaConfigurationError(`${context} options must be a plain object.`);
        }
        assertNoUnknownKeys(rawOpts, context);
        const source = validateSource(rawOpts, context);

        const autoConnect = rawOpts.autoConnect === undefined ? true : Boolean(rawOpts.autoConnect);
        const verifyConnection =
          rawOpts.verifyConnection === undefined ? false : Boolean(rawOpts.verifyConnection);
        const owned = source !== "client";
        const shouldDisconnect =
          rawOpts.autoDisconnect === undefined ? owned : Boolean(rawOpts.autoDisconnect);
        const logger = packageLogger(rootLogger, "prisma");
        const startedAt = Date.now();

        let rawClient: PrismaClientLike;
        let target = "custom";
        if (source === "client") {
          rawClient = rawOpts.client as PrismaClientLike;
          target = rawClient.contract?.target ?? "custom";
        } else if (source === "factory") {
          rawClient = await (
            rawOpts.factory as () => PrismaClientLike | Promise<PrismaClientLike>
          )();
          target = rawClient.contract?.target ?? "custom";
        } else {
          const created = await createTargetClient(rawOpts);
          rawClient = created.client;
          target = created.target;
        }

        if (autoConnect && typeof rawClient.connect === "function") {
          try {
            await rawClient.connect();
          } catch (cause) {
            if (shouldDisconnect && typeof rawClient.close === "function") {
              await rawClient.close().catch(() => {});
            }
            throw new PrismaConfigurationError(
              `Failed to connect Prisma client "${connectionName}".`,
              { cause },
            );
          }
        }

        if (verifyConnection) {
          try {
            await pingPrismaClient(rawClient);
          } catch (cause) {
            if (shouldDisconnect && typeof rawClient.close === "function") {
              await rawClient.close().catch(() => {});
            }
            throw new PrismaConfigurationError(
              `Failed to verify Prisma client "${connectionName}".`,
              { cause },
            );
          }
        }

        const host = new PrismaTransactionHost(rawClient, connectionName, {
          logger,
          eventBus,
        });
        const wrappedClient = transactionAware(rawClient, host);

        safeLog(() =>
          logger.debug(`Prisma client "${connectionName}" connected (${target}).`, {
            event: PRISMA_EVENTS.ClientConnected,
            connection: connectionName,
            target,
            durationMs: Date.now() - startedAt,
          }),
        );
        safeEmit(eventBus, PRISMA_EVENTS.ClientConnected, {
          connection: connectionName,
          target,
          durationMs: Date.now() - startedAt,
          timestamp: Date.now(),
        });

        return { host, wrappedClient, rawClient, shouldDisconnect, target };
      },
    },
    {
      provide: hostToken,
      inject: [stateToken] as const,
      useFactory: (state: { host: PrismaTransactionHost<any> }) => state.host,
    },
    {
      provide: clientToken,
      inject: [stateToken] as const,
      useFactory: (state: { wrappedClient: object }) => state.wrappedClient,
    },
    {
      provide: lifecycleToken,
      inject: [stateToken, LOGGER, EVENT_BUS] as const,
      useFactory: (
        state: {
          readonly rawClient: PrismaClientLike;
          readonly shouldDisconnect: boolean;
          readonly target: string;
        },
        rootLogger: Logger,
        eventBus: EventBus,
      ): OnModuleDestroy => {
        const logger = packageLogger(rootLogger, "prisma");
        return {
          async onModuleDestroy(): Promise<void> {
            if (!state.shouldDisconnect || typeof state.rawClient.close !== "function") return;
            await state.rawClient.close();
            safeLog(() =>
              logger.debug(`Prisma client "${connectionName}" closed.`, {
                event: PRISMA_EVENTS.ClientClosed,
                connection: connectionName,
                target: state.target,
              }),
            );
            safeEmit(eventBus, PRISMA_EVENTS.ClientClosed, {
              connection: connectionName,
              target: state.target,
              timestamp: Date.now(),
            });
          },
        };
      },
    },
  ];

  return {
    module: baseModule,
    global: isGlobal,
    rootToken: clientToken,
    imports: [...imports],
    providers,
    exports: [clientToken, hostToken],
  };
}

/**
 * `@sunxjs/core` 的 Prisma 8 集成模块（基于 contract-based `@prisma/orm-postgres` 与 `@prisma/orm-sqlite`）。
 * - `forRoot()` 支持 `client`、`factory`、`target: "postgres" | "sqlite"` 三种互斥来源；
 * - `forRootAsync()` 推荐使用 `useFactory`（`useClass` / `useExisting` 已弃用）；
 * - 默认 `global: true` 暴露导出 Token 给应用内各模块，可设 `global: false` 收紧可见性；
 * - 注入的客户端默认跟随 `@Transactional()` 与 `PrismaTransactionHost.withTransaction()`。
 */
export class PrismaModule {
  static forRoot<TClient extends PrismaClientLike = any>(
    options: PrismaModuleOptions<TClient>,
  ): DynamicModule {
    if (!isPlainObject(options)) {
      throw new PrismaConfigurationError("PrismaModule.forRoot() options must be a plain object.");
    }
    assertNoUnknownKeys(options as unknown as Record<string, unknown>, "PrismaModule.forRoot()");
    const isGlobal = normalizeGlobalOption(options.global, "PrismaModule.forRoot()");
    validateSource(options as unknown as Record<string, unknown>, "PrismaModule.forRoot()");
    const connectionName = normalizePrismaName(options.name);
    return buildPrismaModule(
      connectionName,
      isGlobal,
      { provide: createToken("sunx:prisma:placeholder"), useValue: options },
      [],
      [],
    );
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: PrismaModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isPlainObject(options)) {
      throw new PrismaConfigurationError(
        "PrismaModule.forRootAsync() options must be a plain object.",
      );
    }
    const isGlobal = normalizeGlobalOption(options.global, "PrismaModule.forRootAsync()");
    const connectionName = normalizePrismaName(options.name);
    const strategyCount =
      (options.useFactory !== undefined ? 1 : 0) +
      (options.useClass !== undefined ? 1 : 0) +
      (options.useExisting !== undefined ? 1 : 0);
    if (strategyCount !== 1) {
      throw new PrismaConfigurationError(
        "PrismaModule.forRootAsync() requires exactly one of useFactory, useClass, or useExisting.",
      );
    }

    const extraProviders: ProviderLike[] = [];
    let optionsProvider: ProviderLike;
    if (options.useFactory) {
      if (typeof options.useFactory !== "function") {
        throw new PrismaConfigurationError(
          "PrismaModule.forRootAsync() useFactory must be a function.",
        );
      }
      optionsProvider = {
        provide: createToken("sunx:prisma:placeholder"),
        inject: (options.inject ?? []) as readonly ProviderDependency[],
        useFactory: async (...deps: unknown[]) =>
          await options.useFactory!(...(deps as ResolvedDependencies<D>)),
      };
    } else if (options.useClass) {
      extraProviders.push(options.useClass);
      optionsProvider = {
        provide: createToken("sunx:prisma:placeholder"),
        inject: [options.useClass] as const,
        useFactory: (factory: PrismaOptionsFactory) => factory.createPrismaOptions(connectionName),
      };
    } else {
      optionsProvider = {
        provide: createToken("sunx:prisma:placeholder"),
        inject: [options.useExisting!] as const,
        useFactory: (factory: PrismaOptionsFactory) => factory.createPrismaOptions(connectionName),
      };
    }

    return buildPrismaModule(
      connectionName,
      isGlobal,
      optionsProvider,
      options.imports ?? [],
      extraProviders,
    );
  }
}
