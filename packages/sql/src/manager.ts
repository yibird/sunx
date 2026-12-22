import {
  packageLogger,
  type Disposable,
  type EventBus,
  type LogContext,
  type Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@sunxjs/core";
import type { SQL } from "bun";
import { SqlClosedError, SqlConfigurationError, SqlConnectionError } from "./errors.ts";
import { SQL_EVENTS } from "./events.ts";
import { unwrapSql } from "./handles.ts";
import { detectSqlAdapter } from "./trace/observation.ts";
import { TELEMETRY_ATTACH } from "./trace/index.ts";
import { type SqlAdapter, type SqlObserver } from "./trace/types.ts";

/** 默认优雅关闭等待毫秒数（调用 Bun `sql.close({ timeout })` 时自动换算为秒）。 */
export const DEFAULT_SQL_CLOSE_TIMEOUT = 5_000;

/** `SqlManager.check()` 返回的健康检查结果。 */
export interface SqlHealthResult {
  readonly name: string;
  readonly status: "up" | "down";
  readonly latencyMs: number;
  readonly error?: unknown;
}

/** 构造 `SqlManager` 的内部/高级配置项。 */
export interface SqlManagerOptions {
  readonly name: string;
  readonly sql: SQL;
  readonly verifyConnection?: boolean;
  readonly closeTimeout?: number;
  readonly logger?: Logger;
  readonly eventBus?: EventBus;
  /** @internal 供 `SqlModule` 动态挂载 `SqlObserver`（如 `@sunxjs/observability` 自动桥接）。 */
  readonly attachObserver?: (observer: SqlObserver) => void;
}

function safeLog(
  logger: Logger | undefined,
  level: "debug" | "info" | "warn" | "error",
  message: string,
  context: LogContext,
  error?: unknown,
): void {
  if (!logger) return;
  try {
    if (level === "error") {
      logger.error(message, error, context);
    } else if (level === "warn") {
      logger.warn(message, context);
    } else if (level === "info") {
      logger.info(message, context);
    } else {
      logger.debug(message, context);
    }
  } catch {
    // 日志是旁路能力，失败不得改变数据库主流程。
  }
}

function safeEmit(
  eventBus: EventBus | undefined,
  eventName: string,
  payload: Record<string, unknown>,
): void {
  if (!eventBus) return;
  try {
    eventBus.emit(eventName, Object.freeze(payload));
  } catch {
    // 事件监听异常由发布方隔离。
  }
}

/**
 * 托管单个命名 `Bun.SQL` 连接池的生命周期、启动连通性校验与健康检查。
 * 业务查询仍直接使用原生的 `Bun.SQL` 实例（通过 `Sql` 或 `SqlModule.token(name)` 注入）。
 */
export class SqlManager implements OnModuleInit, OnModuleDestroy, Disposable, AsyncDisposable {
  readonly name: string;
  readonly sql: SQL;
  readonly adapter: SqlAdapter;
  readonly closeTimeout: number;

  private readonly rawSql: SQL;
  private readonly verifyConnection: boolean;
  private readonly logger: Logger | undefined;
  private readonly eventBus: EventBus | undefined;
  private readonly attachObserver: ((observer: SqlObserver) => void) | undefined;
  private _closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: SqlManagerOptions) {
    if (typeof options.name !== "string" || options.name.length === 0) {
      throw new SqlConfigurationError("SqlManager name must be a non-empty string.");
    }
    const closeTimeout = options.closeTimeout ?? DEFAULT_SQL_CLOSE_TIMEOUT;
    if (typeof closeTimeout !== "number" || !Number.isFinite(closeTimeout) || closeTimeout < 0) {
      throw new SqlConfigurationError(
        "SqlManager closeTimeout must be a non-negative finite number (in milliseconds).",
      );
    }
    this.name = options.name;
    this.sql = options.sql;
    this.rawSql = unwrapSql(options.sql) ?? options.sql;
    this.adapter = detectSqlAdapter(this.rawSql);
    this.closeTimeout = closeTimeout;
    this.verifyConnection = options.verifyConnection ?? true;
    this.logger = options.logger ? packageLogger(options.logger, "sql") : undefined;
    this.eventBus = options.eventBus;
    this.attachObserver = options.attachObserver;
  }

  /** @internal 供 `@sunxjs/observability` 等跨包观测桥接在运行期按需挂载 `SqlObserver`。 */
  [TELEMETRY_ATTACH](observer: SqlObserver): void {
    this.attachObserver?.(observer);
  }

  get closed(): boolean {
    return this._closed;
  }

  /** 在启动期执行 `SELECT 1` 校验数据库连通性；失败时抛出 `SqlConnectionError`。 */
  async verify(): Promise<void> {
    if (this._closed) {
      throw new SqlClosedError(this.name);
    }
    const startedAt = performance.now();
    try {
      await this.rawSql`SELECT 1`;
      const latencyMs = Math.max(0, performance.now() - startedAt);
      safeLog(this.logger, "debug", `SQL connection "${this.name}" verified.`, {
        event: SQL_EVENTS.connectionVerified,
        connection: this.name,
        adapter: this.adapter,
        durationMs: latencyMs,
      });
      safeEmit(this.eventBus, SQL_EVENTS.connectionVerified, {
        connection: this.name,
        adapter: this.adapter,
        durationMs: latencyMs,
      });
    } catch (error) {
      const latencyMs = Math.max(0, performance.now() - startedAt);
      safeLog(
        this.logger,
        "error",
        `SQL connection "${this.name}" failed verification.`,
        {
          event: SQL_EVENTS.connectionVerifyFailed,
          connection: this.name,
          adapter: this.adapter,
          durationMs: latencyMs,
        },
        error,
      );
      safeEmit(this.eventBus, SQL_EVENTS.connectionVerifyFailed, {
        connection: this.name,
        adapter: this.adapter,
        durationMs: latencyMs,
      });
      throw new SqlConnectionError(
        this.name,
        `Failed to verify SQL connection "${this.name}" (adapter: ${this.adapter}).`,
        { cause: error },
      );
    }
  }

  /**
   * 执行 `SELECT 1` 健康检查并返回结构化状态，不向外抛错。
   * 连接已关闭或查询失败时返回 `status: "down"` 与对应 `error`。
   */
  async check(): Promise<SqlHealthResult> {
    const startedAt = performance.now();
    if (this._closed) {
      const result: SqlHealthResult = {
        name: this.name,
        status: "down",
        latencyMs: 0,
        error: new SqlClosedError(this.name),
      };
      safeEmit(this.eventBus, SQL_EVENTS.connectionHealthChecked, {
        connection: this.name,
        adapter: this.adapter,
        status: result.status,
        latencyMs: result.latencyMs,
      });
      return result;
    }
    try {
      await this.rawSql`SELECT 1`;
      const latencyMs = Math.max(0, performance.now() - startedAt);
      safeEmit(this.eventBus, SQL_EVENTS.connectionHealthChecked, {
        connection: this.name,
        adapter: this.adapter,
        status: "up",
        latencyMs,
      });
      return { name: this.name, status: "up", latencyMs };
    } catch (error) {
      const latencyMs = Math.max(0, performance.now() - startedAt);
      safeLog(this.logger, "warn", `SQL health check failed for connection "${this.name}".`, {
        event: SQL_EVENTS.connectionHealthChecked,
        connection: this.name,
        adapter: this.adapter,
        status: "down",
        durationMs: latencyMs,
      });
      safeEmit(this.eventBus, SQL_EVENTS.connectionHealthChecked, {
        connection: this.name,
        adapter: this.adapter,
        status: "down",
        latencyMs,
      });
      return { name: this.name, status: "down", latencyMs, error };
    }
  }

  /** 幂等关闭底层 `Bun.SQL` 连接池；未指定 `timeout` 时使用配置的 `closeTimeout`（毫秒）。 */
  close(options?: { readonly timeout?: number }): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }
    const timeout = options?.timeout ?? this.closeTimeout;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0) {
      return Promise.reject(
        new SqlConfigurationError(
          "SqlManager.close() timeout must be a non-negative finite number (in milliseconds).",
        ),
      );
    }
    this._closed = true;
    const startedAt = performance.now();
    this.closePromise = (async () => {
      try {
        await this.rawSql.close({ timeout: timeout / 1000 });
        const durationMs = Math.max(0, performance.now() - startedAt);
        safeLog(this.logger, "debug", `SQL connection "${this.name}" closed.`, {
          event: SQL_EVENTS.connectionClosed,
          connection: this.name,
          adapter: this.adapter,
          durationMs,
        });
        safeEmit(this.eventBus, SQL_EVENTS.connectionClosed, {
          connection: this.name,
          adapter: this.adapter,
          durationMs,
        });
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt);
        safeLog(
          this.logger,
          "error",
          `Failed to close SQL connection "${this.name}".`,
          {
            event: SQL_EVENTS.connectionCloseFailed,
            connection: this.name,
            adapter: this.adapter,
            durationMs,
          },
          error,
        );
        safeEmit(this.eventBus, SQL_EVENTS.connectionCloseFailed, {
          connection: this.name,
          adapter: this.adapter,
          durationMs,
        });
        throw new SqlConnectionError(this.name, `Failed to close SQL connection "${this.name}".`, {
          cause: error,
        });
      }
    })();
    return this.closePromise;
  }

  async onModuleInit(): Promise<void> {
    if (this.verifyConnection) {
      await this.verify();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  async dispose(): Promise<void> {
    await this.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

Object.defineProperty(SqlManager.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "sql",
  enumerable: false,
});
