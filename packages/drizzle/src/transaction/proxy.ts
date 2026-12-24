import { SQL } from "bun";
import { NoTransactionError } from "../errors.ts";
import type { DrizzleTxConfig } from "./types.ts";
import { txSqlHandles } from "./handles.ts";
import { DB_ONLY_PROPS } from "./sqlite.ts";
import { DrizzleTransactionHost } from "./host.ts";
import { isFunc } from "@sunxjs/core/internal";

const dbHosts = new WeakMap<object, DrizzleTransactionHost<any>>();

/** 从 Drizzle 的 `Bun.SQL` 事务（或被事务代理包裹的 `db`）中提取底层 `Bun.SQL` 事务句柄。 */
export function bunSqlOf(tx: unknown): SQL {
  if (!tx || (typeof tx !== "object" && !isFunc(tx))) {
    throw new NoTransactionError("bunSqlOf() requires an active Drizzle Bun.SQL transaction.");
  }
  // 若传入的是 transactionAware() 代理后的 db，优先从其 host.sql 提取
  const host = dbHosts.get(tx);
  if (host) {
    return host.sql;
  }
  const registered = txSqlHandles.get(tx);
  if (registered) {
    return registered;
  }
  // 回退检查 Drizzle Bun.SQL 事务 session.client（注意：bun:sqlite 没有 Bun.SQL 句柄）
  const session = (tx as { session?: { client?: unknown } }).session;
  const client = session?.client;
  if (client instanceof SQL) {
    return client;
  }
  throw new NoTransactionError(
    "No Bun.SQL transaction handle is associated with the provided object. bun:sqlite and plain databases are not supported.",
  );
}

/**
 * 将 Drizzle 数据库包裹为事务感知 Proxy（保留 `instanceof`、键枚举与 `$client`）。
 * 可在测试中配合 `overrideProvider(getDrizzleToken())` 独立使用。
 */
export function transactionAware<TDb extends object>(
  db: TDb,
  host: DrizzleTransactionHost<TDb> = new DrizzleTransactionHost(db, "default"),
): TDb {
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (DB_ONLY_PROPS.has(prop)) {
        return Reflect.get(target, prop, target);
      }
      if (prop === "transaction" && !host.isBunSqlite) {
        return (fn: (tx: TDb) => Promise<unknown>, config?: unknown) => {
          const propagation = host.isTransactionActive() ? "nested" : "required";
          return host.withTransaction(
            {
              propagation,
              ...(config === undefined ? {} : { config: config as DrizzleTxConfig<TDb> }),
            },
            fn,
          );
        };
      }
      const current = host.tx;
      const value = Reflect.get(current, prop, current === target ? receiver : current);
      if (isFunc(value) && current !== target) {
        return (value as (...args: unknown[]) => unknown).bind(current);
      }
      return value;
    },
  });
  dbHosts.set(proxy, host);
  return proxy;
}

export function getHostForWrappedDb(db: unknown): DrizzleTransactionHost<any> | undefined {
  if (!db || (typeof db !== "object" && !isFunc(db))) return undefined;
  return dbHosts.get(db);
}
