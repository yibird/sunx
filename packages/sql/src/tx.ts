import { AsyncLocalStorage } from "node:async_hooks";

/** 跨 ORM 共享的事务传播语义。 */
export type TransactionPropagation = "required" | "nested" | "requiresNew";

/** 跨 ORM 共享的提交后回调签名。 */
export type AfterCommitCallback = () => void | Promise<void>;

/** 跨数据库/ORM 共享的语义错误分类，便于业务与 HTTP 错误过滤器映射 `409` / `422` / `400`。 */
export type SqlErrorKind =
  "unique" | "foreignKey" | "missingReference" | "notNull" | "check" | "invalidValue" | "conflict";

/** 跨 ORM 统一的事务已结束错误品牌符号。 */
export const TRANSACTION_FINISHED_BRAND = Symbol.for("sunx:tx:finished");

/** 跨 ORM 统一的 SQLite 事务排队超时错误品牌符号。 */
export const ACQUIRE_TIMEOUT_BRAND = Symbol.for("sunx:tx:acquire-timeout");

/** SQLite 单连接事务排队默认超时时间（毫秒）。 */
export const DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS = 30_000;

/** 识别任意 ORM 抛出的事务已结束错误（基于 `Symbol.for("sunx:tx:finished")` 品牌）。 */
export function isTransactionFinishedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<PropertyKey, unknown>)[TRANSACTION_FINISHED_BRAND] === true
  );
}

/** 识别任意 ORM 抛出的 SQLite 事务排队超时错误（基于 `Symbol.for("sunx:tx:acquire-timeout")` 品牌）。 */
export function isAcquireTimeoutError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<PropertyKey, unknown>)[ACQUIRE_TIMEOUT_BRAND] === true
  );
}

/**
 * 识别 `Bun.SQL` / `bun:sqlite` / `pg` / `mysql2` 及 ORM 包装错误（递归检查 `cause`），
 * 归类为稳定的语义错误类别。
 */
export function classifySqlError(error: unknown): SqlErrorKind | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      readonly code?: unknown;
      readonly errno?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };
    const code = typeof record.code === "string" ? record.code : undefined;
    const errno = typeof record.errno === "number" ? record.errno : undefined;
    const message = typeof record.message === "string" ? record.message : "";

    // PostgreSQL SQLSTATE
    if (code === "23505") return "unique";
    if (code === "23503") {
      return /is not present in table/i.test(message) ? "missingReference" : "foreignKey";
    }
    if (code === "23502") return "notNull";
    if (code === "23514") return "check";
    if (code === "22P02" || code === "22001" || code === "22003" || code === "22007") {
      return "invalidValue";
    }
    if (code === "40001" || code === "40P01") return "conflict";

    // MySQL / MariaDB
    if (errno === 1062 || code === "ER_DUP_ENTRY") return "unique";
    if (errno === 1451 || code === "ER_ROW_IS_REFERENCED_2") return "foreignKey";
    if (errno === 1452 || code === "ER_NO_REFERENCED_ROW_2") return "missingReference";
    if (errno === 1048 || code === "ER_BAD_NULL_ERROR") return "notNull";
    if (errno === 3819 || code === "ER_CHECK_CONSTRAINT_VIOLATED") return "check";
    if (errno === 1213 || code === "ER_LOCK_DEADLOCK") return "conflict";
    if (errno === 1406 || errno === 1264 || errno === 1366) return "invalidValue";

    // SQLite / bun:sqlite
    if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
      return "unique";
    }
    if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") return "foreignKey";
    if (code === "SQLITE_CONSTRAINT_NOTNULL") return "notNull";
    if (code === "SQLITE_CONSTRAINT_CHECK") return "check";
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return "conflict";

    // Message fallback for wrapped SQLite errors
    if (/UNIQUE constraint failed/i.test(message)) return "unique";
    if (/FOREIGN KEY constraint failed/i.test(message)) return "foreignKey";
    if (/NOT NULL constraint failed/i.test(message)) return "notNull";
    if (/CHECK constraint failed/i.test(message)) return "check";

    current = record.cause;
  }
  return undefined;
}

interface Turn {
  readonly id: symbol;
}

interface Waiter {
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly acquire: () => void;
}

/**
 * 绑定在底层 SQLite `Database` 实例上的事务串行协调器（`O(1)` 队列出队 + `AsyncLocalStorage` 重入）。
 * 多个数据库名或 ORM 模块共享同一个 `Database` 对象时自动共享同一条 FIFO 队列。
 */
export class SqliteTurnCoordinator {
  readonly #als = new AsyncLocalStorage<Turn>();
  #queue: Array<Waiter | undefined> = [];
  #head = 0;
  #active: Turn | undefined;

  hasCurrentTurn(): boolean {
    const store = this.#als.getStore();
    return store !== undefined && store === this.#active;
  }

  isBusy(): boolean {
    return this.#active !== undefined;
  }

  async runInTurn<T>(
    connectionName: string,
    timeoutMs: number,
    fn: () => Promise<T>,
    createTimeoutError?: (connectionName: string, timeoutMs: number) => Error,
  ): Promise<T> {
    if (this.hasCurrentTurn()) {
      return fn();
    }
    const turn = await this.#acquire(connectionName, timeoutMs, createTimeoutError);
    try {
      return await this.#als.run(turn, fn);
    } finally {
      this.#release(turn);
    }
  }

  #acquire(
    connectionName: string,
    timeoutMs: number,
    createTimeoutError?: (connectionName: string, timeoutMs: number) => Error,
  ): Promise<Turn> {
    if (this.#active === undefined && this.#head >= this.#queue.length) {
      const turn: Turn = { id: Symbol("sunx-sqlite-turn") };
      this.#active = turn;
      return Promise.resolve(turn);
    }

    return new Promise<Turn>((resolve, reject) => {
      const waiter: Waiter = {
        cancelled: false,
        timer: undefined,
        acquire: () => {
          if (waiter.timer !== undefined) {
            clearTimeout(waiter.timer);
            waiter.timer = undefined;
          }
          const turn: Turn = { id: Symbol("sunx-sqlite-turn") };
          this.#active = turn;
          resolve(turn);
        },
      };

      if (Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          waiter.cancelled = true;
          waiter.timer = undefined;
          const err = createTimeoutError
            ? createTimeoutError(connectionName, timeoutMs)
            : Object.assign(
                new Error(
                  `Timed out after ${timeoutMs}ms waiting to acquire the SQLite transaction turn for database "${connectionName}".`,
                ),
                { [ACQUIRE_TIMEOUT_BRAND]: true, connection: connectionName, timeoutMs },
              );
          reject(err);
        }, timeoutMs);
        waiter.timer.unref?.();
      }

      this.#queue.push(waiter);
    });
  }

  #release(turn: Turn): void {
    if (this.#active !== turn) return;
    this.#active = undefined;
    while (this.#head < this.#queue.length) {
      const next = this.#queue[this.#head];
      this.#queue[this.#head] = undefined;
      this.#head++;
      if (next && !next.cancelled) {
        if (this.#head >= this.#queue.length) {
          this.#queue.length = 0;
          this.#head = 0;
        } else if (this.#head >= 64 && this.#head * 2 >= this.#queue.length) {
          this.#queue = this.#queue.slice(this.#head);
          this.#head = 0;
        }
        next.acquire();
        return;
      }
    }
    this.#queue.length = 0;
    this.#head = 0;
  }
}

const coordinators = new WeakMap<object, SqliteTurnCoordinator>();

/** 获取或创建绑定到目标连接对象（如 `bun:sqlite` `Database`）的共享串行事务协调器。 */
export function getSqliteTurnCoordinator(target: object): SqliteTurnCoordinator {
  let coordinator = coordinators.get(target);
  if (!coordinator) {
    coordinator = new SqliteTurnCoordinator();
    coordinators.set(target, coordinator);
  }
  return coordinator;
}
