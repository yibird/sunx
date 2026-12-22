import { isNonArrayObject } from "@sunxjs/core/internal";
import { PrismaConfigurationError } from "./errors.ts";
import type { PrismaClientLike } from "./transaction/types.ts";

export async function createTargetClient(options: Record<string, unknown>): Promise<{
  client: PrismaClientLike;
  target: "postgres" | "sqlite";
}> {
  const target = options.target as "postgres" | "sqlite";
  if (target === "postgres") {
    let runtimeMod: { default: (opts: Record<string, unknown>) => PrismaClientLike };
    try {
      runtimeMod = (await import("@prisma/orm-postgres/runtime")) as unknown as {
        default: (opts: Record<string, unknown>) => PrismaClientLike;
      };
    } catch (cause) {
      throw new PrismaConfigurationError(
        'Failed to load "@prisma/orm-postgres/runtime". Install "@prisma/orm-postgres" to use target: "postgres".',
        { cause },
      );
    }
    const extra = isNonArrayObject(options.config)
      ? (options.config as Record<string, unknown>)
      : undefined;
    const clientOpts: Record<string, unknown> = {
      ...extra,
      contract: options.contract,
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.binding === undefined ? {} : { binding: options.binding }),
      ...(options.pg === undefined ? {} : { pg: options.pg }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.poolOptions === undefined ? {} : { poolOptions: options.poolOptions }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.collections === undefined ? {} : { collections: options.collections }),
      ...(options.transactionOptions === undefined
        ? {}
        : { transactionOptions: options.transactionOptions }),
    };
    return { client: runtimeMod.default(clientOpts), target };
  }

  let runtimeMod: { default: (opts: Record<string, unknown>) => PrismaClientLike };
  try {
    runtimeMod = (await import("@prisma/orm-sqlite/runtime")) as unknown as {
      default: (opts: Record<string, unknown>) => PrismaClientLike;
    };
  } catch (cause) {
    throw new PrismaConfigurationError(
      'Failed to load "@prisma/orm-sqlite/runtime". Install "@prisma/orm-sqlite" to use target: "sqlite".',
      { cause },
    );
  }
  const extra = isNonArrayObject(options.config)
    ? (options.config as Record<string, unknown>)
    : undefined;
  const clientOpts: Record<string, unknown> = {
    ...extra,
    contract: options.contract,
    ...(options.path === undefined ? {} : { path: options.path }),
    ...(options.collections === undefined ? {} : { collections: options.collections }),
    ...(options.transactionOptions === undefined
      ? {}
      : { transactionOptions: options.transactionOptions }),
  };
  return { client: runtimeMod.default(clientOpts), target };
}
