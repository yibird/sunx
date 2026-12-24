import { createToken, type TypedToken } from "@sunxjs/core";
import { DrizzleConfigurationError } from "./errors.ts";
import type { DrizzleTransactionHost } from "./transaction/host.ts";
import { isString } from "@sunxjs/core/internal";

/** 默认数据库连接名称。 */
export const DEFAULT_DRIZZLE_NAME = "default";

const drizzleTokens = new Map<string, TypedToken<any>>();
const hostTokens = new Map<string, TypedToken<DrizzleTransactionHost<any>>>();

export function normalizeDrizzleName(name?: string): string {
  if (name === undefined) return DEFAULT_DRIZZLE_NAME;
  if (!isString(name) || name.trim().length === 0) {
    throw new DrizzleConfigurationError("Drizzle database name must be a non-empty string.");
  }
  return name;
}

/** 获取指定名称的事务感知 Drizzle 数据库强类型 DI Token（同名返回同一引用）。 */
export function getDrizzleToken<TDb extends object = any>(
  name: string = DEFAULT_DRIZZLE_NAME,
): TypedToken<TDb> {
  const key = normalizeDrizzleName(name);
  let token = drizzleTokens.get(key);
  if (!token) {
    token = createToken<any>(`sunx:drizzle:db:${key}`);
    drizzleTokens.set(key, token);
  }
  return token as TypedToken<TDb>;
}

/** 获取指定名称的 `DrizzleTransactionHost` 强类型 DI Token（同名返回同一引用）。 */
export function getDrizzleTransactionHostToken<TDb extends object = any>(
  name: string = DEFAULT_DRIZZLE_NAME,
): TypedToken<DrizzleTransactionHost<TDb>> {
  const key = normalizeDrizzleName(name);
  let token = hostTokens.get(key);
  if (!token) {
    token = createToken<DrizzleTransactionHost<any>>(`sunx:drizzle:host:${key}`);
    hostTokens.set(key, token);
  }
  return token as TypedToken<DrizzleTransactionHost<TDb>>;
}
