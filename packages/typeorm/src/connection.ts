import { errorMessage } from "@sunxjs/core/internal";
import type { EventBus, Logger } from "@sunxjs/core";
import { DataSource, type DataSourceOptions } from "typeorm";
import { TypeOrmInitializationError } from "./errors.ts";
import { TYPEORM_EVENTS } from "./events.ts";
import { BunSqliteDriver } from "./sqlite-driver.ts";
import { DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS } from "./sqlite-turns.ts";
import { normalizeDataSourceName } from "./tokens.ts";
import {
  type TypeOrmModuleExtraOptions,
  type TypeOrmModuleOptions,
  validateExtraOptions,
} from "./options.ts";
import { safeEmit, safeLog } from "./diagnostics.ts";

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function stripExtraOptions(options: TypeOrmModuleOptions): {
  readonly dsOptions: DataSourceOptions;
  readonly extra: Required<
    Pick<
      TypeOrmModuleExtraOptions,
      | "name"
      | "global"
      | "autoLoadEntities"
      | "retryAttempts"
      | "retryDelay"
      | "manualInitialization"
      | "acquireTimeout"
    >
  >;
} {
  const {
    name,
    global,
    autoLoadEntities,
    retryAttempts,
    retryDelay,
    manualInitialization,
    acquireTimeout,
    ...rest
  } = options;
  validateExtraOptions(options);
  return {
    dsOptions: rest as DataSourceOptions,
    extra: {
      name: normalizeDataSourceName(name),
      global: global ?? true,
      autoLoadEntities: autoLoadEntities === true,
      retryAttempts: retryAttempts ?? 0,
      retryDelay: retryDelay ?? 3_000,
      manualInitialization: manualInitialization === true,
      acquireTimeout: acquireTimeout ?? DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS,
    },
  };
}

export function applySqliteDriverDefault(options: DataSourceOptions): DataSourceOptions {
  if (options.type === "better-sqlite3" && !(options as { driver?: unknown }).driver) {
    return { ...options, driver: BunSqliteDriver } as DataSourceOptions;
  }
  return options;
}

export async function initializeWithRetry(
  dataSource: DataSource,
  name: string,
  extra: { readonly retryAttempts: number; readonly retryDelay: number },
  logger: Logger,
  eventBus: EventBus,
): Promise<void> {
  const maxAttempts = extra.retryAttempts + 1;
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await dataSource.initialize();
      const durationMs = Date.now() - startedAt;
      safeLog(() =>
        logger.debug(`TypeORM DataSource "${name}" initialized.`, {
          event: TYPEORM_EVENTS.DataSourceInitialized,
          dataSource: name,
          type: dataSource.options.type,
          attempts: attempt,
          durationMs,
        }),
      );
      safeEmit(eventBus, TYPEORM_EVENTS.DataSourceInitialized, {
        dataSource: name,
        type: dataSource.options.type,
        attempts: attempt,
        durationMs,
        timestamp: Date.now(),
      });
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const message = errorMessage(error);
        safeLog(() =>
          logger.warn(
            `TypeORM DataSource "${name}" initialization failed (attempt ${attempt}/${maxAttempts}); retrying in ${extra.retryDelay}ms.`,
            {
              event: TYPEORM_EVENTS.DataSourceRetryFailed,
              dataSource: name,
              type: dataSource.options.type,
              attempt,
              maxAttempts,
              retryDelayMs: extra.retryDelay,
              error: message,
            },
          ),
        );
        safeEmit(eventBus, TYPEORM_EVENTS.DataSourceRetryFailed, {
          dataSource: name,
          type: dataSource.options.type,
          attempt,
          maxAttempts,
          retryDelayMs: extra.retryDelay,
          message,
          timestamp: Date.now(),
        });
        await sleep(extra.retryDelay);
      }
    }
  }

  // 若底层驱动在失败前已部分打开连接，尽力清理
  if (dataSource.isInitialized) {
    try {
      await dataSource.destroy();
    } catch {
      /* 保留原始初始化错误 */
    }
  }

  throw new TypeOrmInitializationError(name, maxAttempts, undefined, { cause: lastError });
}
