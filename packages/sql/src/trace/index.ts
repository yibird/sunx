import { isPositiveInteger } from "@sunxjs/core/internal";
import { SQL } from "bun";
import { SqlConfigurationError } from "../errors.ts";
import { unwrapSql } from "../handles.ts";
import type { SqlObserver, TraceSqlOptions } from "./types.ts";
import { DEFAULT_MAX_STATEMENT_LENGTH, sanitizeSql } from "./sanitize.ts";
import {
  isObjectLike,
  detectSqlAdapter,
  normalizeSqlObservers,
  type TraceRuntime,
} from "./observation.ts";
import { wrapClient } from "./proxy.ts";

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

export interface AttachableTracedSql {
  readonly sql: SQL;
  attachObserver(observer: SqlObserver): void;
}

/**
 * 创建支持运行时挂载观测器的 `Bun.SQL` 代理：空观测器列表下跳过脱敏、计时与查询包裹。
 * @internal 供 `SqlModule` + `SqlManager[Symbol.for("sunx:telemetry:attach")]` 使用。
 */
export function createAttachableTracedSql(
  sql: SQL,
  options: TraceSqlOptions = {},
): AttachableTracedSql {
  const observers = [...normalizeSqlObservers(options.observer, options.observers)];
  if (options.sanitize !== undefined && typeof options.sanitize !== "function") {
    throw new SqlConfigurationError("traceSql() sanitize must be a function.");
  }
  const maxLength = options.maxStatementLength ?? DEFAULT_MAX_STATEMENT_LENGTH;
  if (!isPositiveInteger(maxLength)) {
    throw new SqlConfigurationError("traceSql() maxStatementLength must be a positive integer.");
  }
  const sanitize = options.sanitize ?? ((query: string) => sanitizeSql(query, maxLength));
  const rawSql = unwrapSql(sql) ?? sql;
  const sources = new Set<unknown>();
  for (const obs of observers) {
    const source = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) sources.add(source);
  }
  const runtime: TraceRuntime = {
    observers,
    adapter: detectSqlAdapter(rawSql),
    connection: options.name,
    sanitize,
  };
  const wrapped = wrapClient(rawSql, runtime);
  return {
    sql: wrapped,
    attachObserver(observer: SqlObserver): void {
      const candidate: unknown = observer;
      if (!isObjectLike(candidate) || typeof candidate.onOperation !== "function") {
        throw new SqlConfigurationError("SQL observer must implement onOperation().");
      }
      const source = candidate[TELEMETRY_SOURCE];
      if (source !== undefined) {
        if (sources.has(source)) return;
        sources.add(source);
      } else if (observers.includes(observer)) {
        return;
      }
      observers.push(observer);
    },
  };
}

export { TELEMETRY_ATTACH };

/**
 * 为 `Bun.SQL` 实例包裹旁路查询/事务/生命周期追踪代理，并保持 `instanceof SQL === true`。
 * 未提供任何观测器时直接返回原实例，零额外开销。
 */
export function traceSql(sql: SQL, options: TraceSqlOptions = {}): SQL {
  if (sql === null || sql === undefined || (typeof sql !== "object" && typeof sql !== "function")) {
    throw new SqlConfigurationError("traceSql() requires a Bun.SQL instance.");
  }
  const observers = [...normalizeSqlObservers(options.observer, options.observers)];
  if (observers.length === 0) {
    return sql;
  }
  if (options.sanitize !== undefined && typeof options.sanitize !== "function") {
    throw new SqlConfigurationError("traceSql() sanitize must be a function.");
  }
  const maxLength = options.maxStatementLength ?? DEFAULT_MAX_STATEMENT_LENGTH;
  if (!isPositiveInteger(maxLength)) {
    throw new SqlConfigurationError("traceSql() maxStatementLength must be a positive integer.");
  }
  const sanitize = options.sanitize ?? ((query: string) => sanitizeSql(query, maxLength));
  const rawSql = unwrapSql(sql) ?? sql;
  const runtime: TraceRuntime = {
    observers,
    adapter: detectSqlAdapter(rawSql),
    connection: options.name,
    sanitize,
  };
  return wrapClient(rawSql, runtime);
}
