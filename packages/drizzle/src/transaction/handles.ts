import { SQL } from "bun";

export const txSqlHandles = new WeakMap<object, SQL>();

export function extractBunSqlHandle(tx: unknown): SQL | undefined {
  if (!tx || typeof tx !== "object") return undefined;
  const client = (tx as { session?: { client?: unknown } }).session?.client;
  if (client instanceof SQL) return client;
  return undefined;
}
