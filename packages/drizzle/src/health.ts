import type { Database } from "bun:sqlite";
import { SQL } from "bun";
import { isArray, isFunc } from "@sunxjs/core/internal";

function isSqliteDb(value: unknown): value is Database {
  if (!value || typeof value !== "object" || value instanceof SQL) return false;
  const c = value as { query?: unknown; prepare?: unknown };
  return isFunc(c.query) && isFunc(c.prepare);
}

async function pingClient(client: unknown): Promise<void> {
  if (client instanceof SQL) {
    await client`SELECT 1`;
    return;
  }
  if (isSqliteDb(client)) {
    client.query("SELECT 1").get();
    return;
  }
  throw new Error("Unsupported Drizzle client for health check.");
}

/**
 * 创建与 `@sunxjs/http-health` `health({ checks: { drizzle: drizzleCheck(db) } })` 兼容的健康检查函数。
 * 若传入的是 `withReplicas()` 数据库，会同时探测主库与所有只读副本。
 */
export function drizzleCheck(db: object): () => Promise<void> {
  return async (): Promise<void> => {
    const rec = db as {
      $client?: unknown;
      $primary?: { $client?: unknown };
      $replicas?: readonly { $client?: unknown }[];
    };
    const targets: unknown[] = [];
    if (rec.$primary?.$client) {
      targets.push(rec.$primary.$client);
      if (isArray(rec.$replicas)) {
        for (const r of rec.$replicas) {
          if (r?.$client) targets.push(r.$client);
        }
      }
    } else if (rec.$client) {
      targets.push(rec.$client);
    }

    if (targets.length === 0) {
      throw new Error("Drizzle database does not expose any pingable $client.");
    }
    for (const target of targets) {
      await pingClient(target);
    }
  };
}
