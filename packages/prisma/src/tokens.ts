import { createToken, type TypedToken } from "@sunxjs/core";
import { PrismaConfigurationError } from "./errors.ts";
import type { PrismaTransactionHost } from "./transaction/host.ts";
import { isString } from "@sunxjs/core/internal";

/** 默认 Prisma 客户端名称。 */
export const DEFAULT_PRISMA_NAME = "default";

const prismaTokens = new Map<string, TypedToken<any>>();
const hostTokens = new Map<string, TypedToken<PrismaTransactionHost<any>>>();

export function normalizePrismaName(name?: string): string {
  if (name === undefined) return DEFAULT_PRISMA_NAME;
  if (!isString(name) || name.trim().length === 0) {
    throw new PrismaConfigurationError("Prisma client name must be a non-empty string.");
  }
  return name;
}

/** 获取指定名称的事务感知 Prisma 8 客户端强类型 DI Token（同名返回同一引用）。 */
export function getPrismaToken<TClient extends object = any>(
  name: string = DEFAULT_PRISMA_NAME,
): TypedToken<TClient> {
  const key = normalizePrismaName(name);
  let token = prismaTokens.get(key);
  if (!token) {
    token = createToken<any>(`sunx:prisma:client:${key}`);
    prismaTokens.set(key, token);
  }
  return token as TypedToken<TClient>;
}

/** 获取指定名称的 `PrismaTransactionHost` 强类型 DI Token（同名返回同一引用）。 */
export function getPrismaTransactionHostToken<TClient extends object = any>(
  name: string = DEFAULT_PRISMA_NAME,
): TypedToken<PrismaTransactionHost<TClient>> {
  const key = normalizePrismaName(name);
  let token = hostTokens.get(key);
  if (!token) {
    token = createToken<PrismaTransactionHost<any>>(`sunx:prisma:host:${key}`);
    hostTokens.set(key, token);
  }
  return token as TypedToken<PrismaTransactionHost<TClient>>;
}
