import { PrismaTransactionError } from "../errors.ts";
import type { PrismaTxConfig } from "./types.ts";
import { PrismaTransactionHost } from "./host.ts";
import { isFunc } from "@sunxjs/core/internal";

/** Prisma 8 中随事务上下文重定向到 `host.tx` 的查询成员。 */
const TX_QUERY_MEMBERS = new Set<PropertyKey>([
  "orm",
  "sql",
  "raw",
  "prepare",
  "fragment",
  "toSql",
  "query",
  "execute",
]);

/** Prisma 8 中始终留在顶层 `host.client` 上的静态与生命周期成员。 */
const CLIENT_ONLY_MEMBERS = new Set<PropertyKey>([
  "connect",
  "close",
  "runtime",
  "enums",
  "nativeEnums",
  "contract",
  "context",
  "stack",
  Symbol.asyncDispose,
]);

/**
 * 将 Prisma 8 客户端包裹为事务感知 Proxy：
 * - 查询成员（`orm`、`sql`、`raw`、`prepare`、`fragment`、`toSql`、`query`、`execute`）跟随 `host.tx`；
 * - `transaction(fn, options?)` 自动经由 `host.withTransaction()`（嵌套时自动使用 savepoint 且拒绝 `options`）；
 * - 静态与生命周期成员（`connect`、`close`、`runtime`、`enums`、`nativeEnums`、`contract`、`context`、`stack`、`[Symbol.asyncDispose]`）始终留在 `host.client`。
 */
export function transactionAware<TClient extends object>(
  client: TClient,
  host: PrismaTransactionHost<TClient>,
): TClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return (fn: (tx: any) => PromiseLike<unknown>, options?: unknown) => {
          if (host.isTransactionActive()) {
            if (options !== undefined) {
              return Promise.reject(
                new PrismaTransactionError(
                  `Cannot pass transaction options to a nested transaction() call on Prisma client "${host.name}".`,
                  { connection: host.name },
                ),
              );
            }
            return host.withTransaction({ propagation: "nested" }, fn);
          }
          return host.withTransaction(
            options === undefined ? {} : { config: options as PrismaTxConfig<TClient> },
            fn,
          );
        };
      }

      if (CLIENT_ONLY_MEMBERS.has(prop)) {
        const value = Reflect.get(target, prop, target);
        return isFunc(value) ? value.bind(target) : value;
      }

      if (TX_QUERY_MEMBERS.has(prop)) {
        const active = host.tx as Record<PropertyKey, unknown>;
        const candidate = Reflect.get(active, prop, active);
        if (candidate !== undefined) {
          return isFunc(candidate) ? candidate.bind(active) : candidate;
        }
      }

      const value = Reflect.get(target, prop, receiver);
      return isFunc(value) ? value.bind(target) : value;
    },
  });
}
