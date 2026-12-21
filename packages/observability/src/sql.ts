import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** 与 `@sunxjs/sql` 的 `SqlObservation` 结构兼容的观测载荷契约（避免强绑定未安装的可选 peer）。 */
export interface SqlObservation {
  readonly operation: string;
  readonly adapter: string;
  readonly outcome: string;
  readonly durationMs: number;
  readonly connection?: string;
  readonly statement?: string;
  readonly command?: string;
  readonly rowCount?: number;
  readonly error?: unknown;
}

/** 与 `@sunxjs/sql` 的 `SqlObserver` 结构兼容的观测器契约。 */
export interface SqlObserver {
  onOperation(observation: SqlObservation): void | Promise<void>;
}

/** `sqlTelemetry()` 的可选配置项。 */
export interface SqlTelemetryOptions {
  /** 追踪 Span 名称前缀，默认 `"sql"`（实际 Span 名形如 `"sql.query"`）。 */
  readonly spanNamePrefix?: string;
  /**
   * 附加到所有 SQL 指标的低基数静态属性。
   * 内置 `sql.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonEmptyOrUnknown(value: unknown): string {
  return nonEmptyString(value) ?? "<unknown>";
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * 将 `@sunxjs/sql` 的 `SqlObserver` 观测转发到 Metrics 与 Tracing。
 * 遵循安全与低基数原则：
 * - 指标标签仅包含 `sql.adapter`、`sql.operation`、`sql.outcome` 及可选 `sql.command`、`sql.connection`（与错误时的 `error.type`）；
 * - 绝不把 `statement` 或绑定参数值写入指标标签；
 * - 脱敏后的 `observation.statement` 仅写入 Span 属性 `db.statement`。
 *
 * - 指标：`sql.operations`、`sql.errors`、`sql.operation.duration`（毫秒）。
 */
export function sqlTelemetry(telemetry: Telemetry, options: SqlTelemetryOptions = {}): SqlObserver {
  const spanNamePrefix = nonEmptyString(options.spanNamePrefix) ?? "sql";
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined ? Object.freeze({ ...options.attributes }) : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);
  const errorAttrsCache = createBoundedCache<TelemetryAttributes>(512);

  return tagTelemetrySource(
    {
      onOperation(observation): void {
        const adapter = nonEmptyString(observation.adapter) ?? "unknown";
        const operation = nonEmptyOrUnknown(observation.operation);
        const outcome = nonEmptyOrUnknown(observation.outcome);
        const command = nonEmptyString(observation.command);
        const connection = nonEmptyString(observation.connection);

        const cacheKey = `${adapter}\0${operation}\0${outcome}\0${command ?? ""}\0${connection ?? ""}`;
        let attributes = attrsCache.get(cacheKey);
        if (attributes === undefined) {
          const builtIn: TelemetryAttributes = {
            "sql.adapter": adapter,
            "sql.operation": operation,
            "sql.outcome": outcome,
            ...(command === undefined ? {} : { "sql.command": command }),
            ...(connection === undefined ? {} : { "sql.connection": connection }),
          };
          attributes = attrsCache.set(
            cacheKey,
            Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
          );
        }

        safeTelemetry(() => telemetry.counter?.("sql.operations", 1, attributes));

        if (isNonNegativeFinite(observation.durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.("sql.operation.duration", observation.durationMs, attributes),
          );
        }

        if (outcome === "error") {
          const errorType = errorTypeOf(observation.error);
          let errorAttributes: TelemetryAttributes;
          if (errorType === undefined) {
            errorAttributes = attributes;
          } else {
            const errKey = `${cacheKey}\0${errorType}`;
            errorAttributes =
              errorAttrsCache.get(errKey) ??
              errorAttrsCache.set(
                errKey,
                Object.freeze({ ...attributes, "error.type": errorType }),
              );
          }
          safeTelemetry(() => telemetry.counter?.("sql.errors", 1, errorAttributes));
        }

        if (typeof telemetry.startSpan === "function") {
          const statement = nonEmptyString(observation.statement);
          const spanAttributes: TelemetryAttributes = {
            "db.system": adapter,
            "db.operation": command ?? operation,
            "sql.operation": operation,
            "sql.outcome": outcome,
            ...(connection === undefined ? {} : { "sql.connection": connection }),
            ...(statement === undefined ? {} : { "db.statement": statement }),
            ...(isNonNegativeFinite(observation.rowCount)
              ? { "sql.row_count": observation.rowCount }
              : {}),
          };
          const span = safeTelemetry(() =>
            telemetry.startSpan?.(`${spanNamePrefix}.${operation}`, spanAttributes, {
              kind: "client",
            }),
          );
          if (span !== undefined) {
            if (outcome === "error" && observation.error !== undefined) {
              safeTelemetry(() => span.recordError?.(observation.error));
            }
            safeTelemetry(() => span.setAttributes?.(spanAttributes));
            safeTelemetry(() => span.end(spanAttributes));
          }
        }
      },
    },
    telemetry,
  );
}
