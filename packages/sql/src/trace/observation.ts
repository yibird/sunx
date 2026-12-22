import { SQL } from "bun";
import { SqlConfigurationError } from "../errors.ts";
import type {
  SqlAdapter,
  SqlOperation,
  SqlOperationOutcome,
  SqlObservation,
  SqlObserver,
} from "./types.ts";

const KNOWN_ADAPTERS = new Set<SqlAdapter>(["postgres", "mysql", "mariadb", "sqlite"]);

export function isObjectLike(value: unknown): value is Record<PropertyKey, unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

/** 安全识别 `Bun.SQL` 实例所使用的适配器类型。 */
export function detectSqlAdapter(sql: SQL): SqlAdapter {
  const options = (sql as { readonly options?: { readonly adapter?: unknown } }).options;
  const adapter = options?.adapter;
  if (typeof adapter === "string" && KNOWN_ADAPTERS.has(adapter as SqlAdapter)) {
    return adapter as SqlAdapter;
  }
  return "unknown";
}

/** 规范化并合并单个或多个观测器。 */
export function normalizeSqlObservers(
  observer?: SqlObserver,
  observers?: readonly SqlObserver[],
): readonly SqlObserver[] {
  const result: SqlObserver[] = [];
  if (observer !== undefined) {
    const candidate: unknown = observer;
    if (!isObjectLike(candidate) || typeof candidate.onOperation !== "function") {
      throw new SqlConfigurationError("SQL observer must implement onOperation().");
    }
    result.push(observer);
  }
  if (observers !== undefined) {
    if (!Array.isArray(observers)) {
      throw new SqlConfigurationError("SQL observers must be an array.");
    }
    for (const item of observers) {
      const candidate: unknown = item;
      if (!isObjectLike(candidate) || typeof candidate.onOperation !== "function") {
        throw new SqlConfigurationError("Each SQL observer must implement onOperation().");
      }
      result.push(item);
    }
  }
  return result;
}

export function emitSqlObservation(
  observers: readonly SqlObserver[],
  observation: SqlObservation,
): void {
  for (const observer of observers) {
    try {
      const result = observer.onOperation(observation);
      if (
        result !== null &&
        result !== undefined &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        Promise.resolve(result).catch(() => {});
      }
    } catch {
      // 观测钩子不得影响 SQL 主流程。
    }
  }
}

export function extractCommand(
  statement: string | undefined,
  result?: unknown,
): string | undefined {
  if (result !== null && typeof result === "object" && "command" in result) {
    const cmd = (result as { readonly command?: unknown }).command;
    if (typeof cmd === "string" && cmd.length > 0) return cmd.toUpperCase();
  }
  if (!statement) return undefined;
  const match = /^[A-Za-z]+/.exec(statement);
  return match ? match[0].toUpperCase() : undefined;
}

export function extractRowCount(result: unknown): number | undefined {
  if (result === null || typeof result !== "object") return undefined;
  if ("count" in result) {
    const count = (result as { readonly count?: unknown }).count;
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) return count;
  }
  if (Array.isArray(result)) return result.length;
  return undefined;
}

export function isCancelledError(error: unknown, wasCancelled: boolean): boolean {
  if (wasCancelled) return true;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === "string" && code.endsWith("QUERY_CANCELLED");
  }
  return false;
}

export interface TraceRuntime {
  readonly observers: SqlObserver[];
  readonly adapter: SqlAdapter;
  readonly connection: string | undefined;
  readonly sanitize: (sql: string) => string;
}

export function buildObservation(
  runtime: TraceRuntime,
  operation: SqlOperation,
  outcome: SqlOperationOutcome,
  startedAt: number,
  extra?: {
    readonly statement?: string;
    readonly command?: string;
    readonly rowCount?: number;
    readonly error?: unknown;
  },
): SqlObservation {
  const durationMs = Math.max(0, performance.now() - startedAt);
  return {
    operation,
    adapter: runtime.adapter,
    outcome,
    durationMs,
    ...(runtime.connection === undefined ? {} : { connection: runtime.connection }),
    ...(extra?.statement === undefined ? {} : { statement: extra.statement }),
    ...(extra?.command === undefined ? {} : { command: extra.command }),
    ...(extra?.rowCount === undefined ? {} : { rowCount: extra.rowCount }),
    ...(extra?.error === undefined ? {} : { error: extra.error }),
  };
}
