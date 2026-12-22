import { Database } from "bun:sqlite";
import { drizzle, type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite";
import type { AnyRelations, EmptyRelations } from "drizzle-orm/relations";
import { DrizzleTransactionHost } from "./transaction/host.ts";
import { installSqliteSyncTransactionGuard } from "./transaction/sqlite.ts";
import { transactionAware } from "./transaction/proxy.ts";

export interface DrizzleInMemoryOptions<TRelations extends AnyRelations = EmptyRelations> {
  /** Drizzle 1.0 `defineRelations()` 对象。 */
  readonly relations?: TRelations;
  /** 可选 Drizzle logger。 */
  readonly logger?: boolean | { logQuery(query: string, params: unknown[]): void };
  /** 键名映射。 */
  readonly casing?: "snake_case" | "camelCase";
  /** 建表初始化回调（在返回前同步执行）。 */
  readonly setup?: (client: Database) => void;
  /** 事务排队等待上限（毫秒），默认不限。 */
  readonly acquireTimeout?: number;
}

export type DrizzleInMemoryDatabase<TRelations extends AnyRelations = EmptyRelations> =
  SQLiteBunDatabase<TRelations> & {
    readonly $client: Database;
    readonly host: DrizzleTransactionHost<SQLiteBunDatabase<TRelations> & { $client: Database }>;
    close(): void;
    dispose(): void;
    [Symbol.dispose](): void;
  };

/**
 * 构建用于单元测试的内存 `bun:sqlite` Drizzle 数据库：
 * - 自动挂载异步 `db.transaction()` 守卫与事务感知 Proxy；
 * - 暴露 `.host`、`close()`、`dispose()` 与 `[Symbol.dispose]()`。
 */
export function drizzleInMemory<TRelations extends AnyRelations = EmptyRelations>(
  options: DrizzleInMemoryOptions<TRelations> = {},
): DrizzleInMemoryDatabase<TRelations> {
  const client = new Database(":memory:");
  options.setup?.(client);

  const rawDb = drizzle({
    client,
    ...(options.relations === undefined ? {} : { relations: options.relations }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.casing === undefined ? {} : { casing: options.casing }),
  });

  installSqliteSyncTransactionGuard(rawDb, "in-memory");
  const host = new DrizzleTransactionHost(rawDb, "in-memory", {
    sqliteClient: client,
    ...(options.acquireTimeout === undefined ? {} : { acquireTimeout: options.acquireTimeout }),
  });
  const wrapped = transactionAware(rawDb, host);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    client.close();
  };

  Object.defineProperty(wrapped, "host", { value: host, enumerable: false });
  Object.defineProperty(wrapped, "close", { value: close, enumerable: false });
  Object.defineProperty(wrapped, "dispose", { value: close, enumerable: false });
  Object.defineProperty(wrapped, Symbol.dispose, { value: close, enumerable: false });

  return wrapped as unknown as DrizzleInMemoryDatabase<TRelations>;
}
