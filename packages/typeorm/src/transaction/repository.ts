import type { EntityManager } from "typeorm";
import { TransactionFinishedError } from "../errors.ts";
import { isFunc } from "@sunxjs/core/internal";

/** 包装事务 `EntityManager`：事务提交或回滚后继续调用任何方法都会抛出 `TransactionFinishedError`。 */
export function createGuardedManager(
  rawManager: EntityManager,
  isFinished: () => boolean,
  dataSourceName: string,
): EntityManager {
  return new Proxy(rawManager, {
    get(target, prop, receiver) {
      if (isFinished()) {
        throw new TransactionFinishedError(
          `Cannot access "${String(prop)}" on a transaction EntityManager after the transaction has finished.`,
          { dataSource: dataSourceName },
        );
      }
      const value = Reflect.get(target, prop, receiver);
      if (isFunc(value)) {
        return (...args: unknown[]) => {
          if (isFinished()) {
            throw new TransactionFinishedError(
              `Cannot call "${String(prop)}" on a transaction EntityManager after the transaction has finished.`,
              { dataSource: dataSourceName },
            );
          }
          return (value as (...inner: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
}

export function wrapDynamicRepository<TRepo extends object>(
  baseRepo: TRepo,
  host: { readonly tx: EntityManager },
): TRepo {
  return new Proxy(baseRepo, {
    get(target, prop, receiver) {
      if (prop === "manager") {
        return host.tx;
      }
      if (prop === "queryRunner") {
        return host.tx.queryRunner;
      }
      if (prop === "extend") {
        const origExtend = Reflect.get(target, "extend", target) as (
          customs: Record<string, unknown>,
        ) => TRepo;
        return (customs: Record<string, unknown>) => {
          const extended = origExtend.call(target, customs);
          return wrapDynamicRepository(extended, host);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
