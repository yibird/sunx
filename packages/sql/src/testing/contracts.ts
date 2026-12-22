import { SQL } from "bun";
import type { SqlManager } from "../manager.ts";
import { traceSql } from "../trace/index.ts";
import { type TraceSqlOptions } from "../trace/types.ts";

/** 创建内存 SQLite `Bun.SQL` 测试实例（可附带 `traceSql` 选项）。 */
export function createMemorySql(traceOptions?: TraceSqlOptions): SQL {
  const raw = new SQL({ adapter: "sqlite", filename: ":memory:" });
  return traceOptions ? traceSql(raw, traceOptions) : raw;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`SqlManager contract failed: ${message}`);
  }
}

/**
 * 校验 `SqlManager` 实现是否满足完整生命周期与健康检查契约。
 * 会实际调用 `verify()`、`check()` 与幂等 `close()`。
 */
export async function verifySqlManagerContract(
  factory: () => SqlManager | Promise<SqlManager>,
): Promise<void> {
  const manager = await factory();
  assert(typeof manager.name === "string" && manager.name.length > 0, "name must be non-empty");
  assert(manager.sql instanceof SQL, "sql must pass instanceof SQL");
  assert(!manager.closed, "manager must start open");

  await manager.verify();

  const healthy = await manager.check();
  assert(healthy.name === manager.name, "health check name must match manager.name");
  assert(healthy.status === "up", "health check must report status 'up' while open");
  assert(
    typeof healthy.latencyMs === "number" &&
      Number.isFinite(healthy.latencyMs) &&
      healthy.latencyMs >= 0,
    "health check latencyMs must be a non-negative finite number",
  );

  // close 必须幂等
  await Promise.all([manager.close(), manager.close()]);
  assert(
    (manager as { readonly closed: boolean }).closed === true,
    "manager must report closed === true after close()",
  );

  const unhealthy = await manager.check();
  assert(unhealthy.status === "down", "health check must report status 'down' after close()");
  assert(unhealthy.error !== undefined, "health check must attach error when status is 'down'");
}
