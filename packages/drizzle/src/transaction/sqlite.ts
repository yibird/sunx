import { isPromiseLike } from "@sunxjs/core/internal";
import type { Database } from "bun:sqlite";
import { SQL } from "bun";
import { DrizzleTransactionError } from "../errors.ts";

export function isBunSqliteClient(value: unknown): value is Database {
  if (!value || typeof value !== "object") return false;
  const candidate = value as {
    query?: unknown;
    exec?: unknown;
    prepare?: unknown;
    close?: unknown;
  };
  return (
    !(value instanceof SQL) &&
    typeof candidate.exec === "function" &&
    typeof candidate.prepare === "function" &&
    typeof candidate.query === "function" &&
    typeof candidate.close === "function"
  );
}

/** 仅应始终从 `host.db`（而非活跃事务）读取的属性。 */
export const DB_ONLY_PROPS = new Set<PropertyKey>([
  "$client",
  "$primary",
  "$replicas",
  "batch",
  "_",
]);

/** 为 `db` 自身安装 `bun:sqlite` 异步回调守卫（不修改 Drizzle 原型）。 */
export function installSqliteSyncTransactionGuard<TDb extends object>(
  db: TDb,
  connectionName: string,
): TDb {
  const original = (db as { transaction?: (...args: unknown[]) => unknown }).transaction;
  if (typeof original !== "function") return db;

  Object.defineProperty(db, "transaction", {
    configurable: true,
    enumerable: false,
    writable: true,
    value(callback: (...args: unknown[]) => unknown, config?: unknown) {
      if (typeof callback !== "function") {
        return original.call(this, callback, config);
      }
      // 在 bun:sqlite 同步事务回调内若返回 Promise，立刻抛出并触发回滚
      const wrapped = (tx: unknown) => {
        const result = callback(tx);
        if (isPromiseLike(result)) {
          // 阻止未处理的 rejection
          void Promise.resolve(result).then(undefined, () => {});
          throw new DrizzleTransactionError(
            `Async callbacks are not supported in db.transaction() on bun:sqlite ("${connectionName}"). Use host.withTransaction() or @Transactional(), or run synchronous queries (.run()/.all()) before returning.`,
            { connection: connectionName },
          );
        }
        return result;
      };
      return original.call(this, wrapped, config);
    },
  });
  return db;
}
