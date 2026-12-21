import { SQL } from "bun";
import { SqlConfigurationError } from "./errors.ts";

const sqlHandleRegistry = new WeakMap<object, SQL>();

/**
 * 将包装对象（如追踪代理、ORM 或仓储句柄）绑定到底层真实 `Bun.SQL` 实例。
 * 若传入的 `sql` 本身已绑定过其他包装，会沿注册表解析到根 `Bun.SQL` 实例。
 */
export function bindSqlHandle<T extends object>(wrapper: T, sql: SQL): T {
  if (
    wrapper === null ||
    wrapper === undefined ||
    (typeof wrapper !== "object" && typeof wrapper !== "function")
  ) {
    throw new SqlConfigurationError("bindSqlHandle() wrapper must be an object or function.");
  }
  if (sql === null || sql === undefined || (typeof sql !== "object" && typeof sql !== "function")) {
    throw new SqlConfigurationError("bindSqlHandle() sql must be a Bun.SQL handle.");
  }
  const underlying = sqlHandleRegistry.get(sql) ?? sql;
  if (wrapper !== underlying) {
    sqlHandleRegistry.set(wrapper, underlying);
  }
  return wrapper;
}

/**
 * 从包装对象或真实 `Bun.SQL` 实例中提取底层 `Bun.SQL` 句柄。
 * 供 ORM、Outbox、分布式锁或会话存储等扩展包在启用追踪时仍能访问真实客户端。
 */
export function unwrapSql(value: unknown): SQL | undefined {
  if (
    value === null ||
    value === undefined ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return undefined;
  }
  const registered = sqlHandleRegistry.get(value);
  if (registered !== undefined) return registered;
  if (value instanceof SQL) return value;
  return undefined;
}
