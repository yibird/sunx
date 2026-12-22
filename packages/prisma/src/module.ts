import { isNonArrayObject } from "@sunxjs/core/internal";
import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  packageLogger,
  type DynamicModule,
  type EventBus,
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
import { PrismaTransactionHost } from "./transaction/host.ts";
import { transactionAware } from "./transaction/proxy.ts";
import type { PrismaClientLike } from "./transaction/types.ts";
import {
  type PrismaModuleOptions,
  type PrismaOptionsFactory,
  type PrismaModuleAsyncOptions,
  assertNoUnknownKeys,
  normalizeGlobalOption,
  validateSource,
} from "./options.ts";
import { safeEmit, safeLog } from "./diagnostics.ts";
import { createTargetClient } from "./client.ts";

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
        if (!isNonArrayObject(rawOpts)) {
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
    if (!isNonArrayObject(options)) {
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
    if (!isNonArrayObject(options)) {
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
