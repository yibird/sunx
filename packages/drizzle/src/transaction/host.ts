import { errorMessage, raceWithAbort } from "@sunxjs/core/internal";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "bun:sqlite";
import type { EventBus, Logger } from "@sunxjs/core";
import { type AfterCommitCallback, getSqliteTurnCoordinator } from "@sunxjs/sql";
import { SQL } from "bun";
import {
  AcquireTimeoutError,
  DrizzleTransactionError,
  NoTransactionError,
  TransactionFinishedError,
} from "../errors.ts";
import { DRIZZLE_EVENTS, type TransactionPropagation } from "../events.ts";
import type {
  DrizzleTxConfig,
  DrizzleTransactionOptions,
  TransactionFrame,
  TransactionStore,
} from "./types.ts";
import { txSqlHandles, extractBunSqlHandle } from "./handles.ts";
import { isAbortError, abortReason } from "./abort.ts";
import { safeLog, safeEmit } from "./diagnostics.ts";
import { isBunSqliteClient } from "./sqlite.ts";

export type { AfterCommitCallback };

const VALID_PROPAGATIONS = new Set<TransactionPropagation>(["required", "nested", "requiresNew"]);

/**
 * 基于 `AsyncLocalStorage` 的 Drizzle 事务宿主。
 *
 * - `host.db`：原始 Drizzle 数据库实例（非代理）；
 * - `host.tx`：事务内返回当前事务对象，事务外返回 `host.db`；
 * - `host.sql`：返回活跃 `Bun.SQL` 事务句柄（无事务或 `bun:sqlite` 时抛出 `NoTransactionError`）；
 * - `bun:sqlite` 上自动使用 `BEGIN` / `SAVEPOINT` / `COMMIT` / `ROLLBACK` 并按 `Database` 串行排队。
 */
export class DrizzleTransactionHost<TDb extends object = any> {
  readonly name: string;
  readonly db: TDb;
  readonly #sqliteClient: Database | undefined;
  readonly #acquireTimeoutMs: number;
  readonly #logger: Logger | undefined;
  readonly #eventBus: EventBus | undefined;
  readonly #als = new AsyncLocalStorage<TransactionStore>();
  readonly #signalAls = new AsyncLocalStorage<AbortSignal>();
  #savepointSeq = 0;

  constructor(
    db: TDb,
    name: string,
    options: {
      readonly sqliteClient?: Database;
      readonly acquireTimeout?: number;
      readonly logger?: Logger;
      readonly eventBus?: EventBus;
    } = {},
  ) {
    this.db = db;
    this.name = name;
    this.#sqliteClient =
      options.sqliteClient ??
      (isBunSqliteClient((db as { $client?: unknown }).$client)
        ? (db as { $client: Database }).$client
        : undefined);
    this.#acquireTimeoutMs = options.acquireTimeout ?? Infinity;
    this.#logger = options.logger;
    this.#eventBus = options.eventBus;
  }

  /** 是否运行在 `bun:sqlite` 原生单连接上。 */
  get isBunSqlite(): boolean {
    return this.#sqliteClient !== undefined;
  }

  /** 当前活跃事务对象；事务外返回 `host.db`。 */
  get tx(): TDb {
    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame) {
      if (store.frame.finished) {
        throw new TransactionFinishedError(
          `The transaction for Drizzle database "${this.name}" has already finished.`,
          { connection: this.name },
        );
      }
      return store.frame.tx as TDb;
    }
    return this.db;
  }

  /** 当前活跃 `Bun.SQL` 事务句柄；事务外或 `bun:sqlite` 上抛出 `NoTransactionError`。 */
  get sql(): SQL {
    const store = this.#als.getStore();
    if (store?.kind !== "active" || !store.frame || store.frame.finished) {
      throw new NoTransactionError(
        `No active Bun.SQL transaction on Drizzle database "${this.name}".`,
        { connection: this.name },
      );
    }
    if (this.#sqliteClient !== undefined) {
      throw new NoTransactionError(
        `bun:sqlite database "${this.name}" does not have a Bun.SQL transaction handle.`,
        { connection: this.name },
      );
    }
    const handle = store.frame.sqlHandle;
    if (!handle) {
      throw new NoTransactionError(
        `Active transaction on Drizzle database "${this.name}" does not expose a Bun.SQL handle.`,
        { connection: this.name },
      );
    }
    return handle;
  }

  /** 当前异步上下文是否处于活跃事务中。 */
  isTransactionActive(): boolean {
    const store = this.#als.getStore();
    return store?.kind === "active" && store.frame !== undefined && !store.frame.finished;
  }

  /** 绑定当前异步上下文的请求级 `AbortSignal`，供 `cancellable: true` 自动感知中止。 */
  runWithSignal<T>(signal: AbortSignal, fn: () => T): T {
    return this.#signalAls.run(signal, fn);
  }

  /** 注册最外层事务提交后回调（savepoint 回滚时丢弃；无事务时立即执行）。 */
  afterCommit(callback: AfterCommitCallback): void {
    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame) {
      if (store.frame.finished) {
        throw new TransactionFinishedError(
          `Cannot register afterCommit() on a finished transaction for Drizzle database "${this.name}".`,
          { connection: this.name },
        );
      }
      store.frame.afterCommit.push(callback);
      return;
    }
    void this.#runSingleAfterCommit(callback);
  }

  /** 在临时脱离事务上下文中运行 `fn`（`host.tx` 与代理 `db` 回到 `host.db`）。 */
  withoutTransaction<T>(fn: () => T): T {
    const current = this.#als.getStore();
    const outerActive =
      (current?.kind === "active" && current.frame !== undefined && !current.frame.finished) ||
      current?.outerActive === true;
    return this.#als.run({ kind: "bypass", frame: undefined, outerActive }, fn);
  }

  /** 在事务中执行 `fn`。 */
  withTransaction<T>(fn: (tx: TDb) => Promise<T>): Promise<T>;
  withTransaction<T>(
    options: DrizzleTransactionOptions<DrizzleTxConfig<TDb>>,
    fn: (tx: TDb) => Promise<T>,
  ): Promise<T>;
  async withTransaction<T>(
    optionsOrFn: DrizzleTransactionOptions<DrizzleTxConfig<TDb>> | ((tx: TDb) => Promise<T>),
    maybeFn?: (tx: TDb) => Promise<T>,
  ): Promise<T> {
    const options: DrizzleTransactionOptions = typeof optionsOrFn === "function" ? {} : optionsOrFn;
    const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
    if (typeof fn !== "function") {
      throw new DrizzleTransactionError("withTransaction() requires a callback function.", {
        connection: this.name,
      });
    }

    const propagation = options.propagation ?? "required";
    if (!VALID_PROPAGATIONS.has(propagation)) {
      throw new DrizzleTransactionError(
        `Invalid transaction propagation "${String(propagation)}". Expected "required", "nested", or "requiresNew".`,
        { connection: this.name },
      );
    }

    const cancellable = options.cancellable !== false;
    const signal = cancellable ? (options.signal ?? this.#signalAls.getStore()) : undefined;
    if (signal?.aborted) {
      throw abortReason(signal);
    }

    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame?.finished) {
      throw new TransactionFinishedError(
        `Cannot start a transaction from a finished transaction context on Drizzle database "${this.name}".`,
        { connection: this.name },
      );
    }

    const activeFrame = store?.kind === "active" ? store.frame : undefined;

    // 1. required：已有活跃事务时直接加入
    if (propagation === "required" && activeFrame) {
      if (options.config !== undefined) {
        throw new DrizzleTransactionError(
          `Cannot pass transaction config when joining an active transaction on Drizzle database "${this.name}".`,
          { connection: this.name },
        );
      }
      return fn(activeFrame.tx as TDb);
    }

    // 2. nested：已有活跃事务时开启 savepoint
    if (propagation === "nested" && activeFrame) {
      if (options.config !== undefined) {
        throw new DrizzleTransactionError(
          `Cannot pass transaction config on a nested savepoint transaction on Drizzle database "${this.name}".`,
          { connection: this.name },
        );
      }
      if (this.#sqliteClient) {
        return this.#executeSqliteSavepoint(activeFrame, fn, signal);
      }
      return this.#executeAsyncNested(activeFrame, fn, signal);
    }

    // 3. bun:sqlite 单连接保护
    if (this.#sqliteClient) {
      if (propagation === "requiresNew" && (activeFrame || store?.outerActive)) {
        throw new DrizzleTransactionError(
          `bun:sqlite database "${this.name}" uses a single connection and cannot execute propagation "requiresNew" inside an active transaction.`,
          { connection: this.name },
        );
      }
      if (store?.kind === "bypass" && store.outerActive) {
        throw new DrizzleTransactionError(
          `Cannot start a new transaction inside withoutTransaction() while an outer bun:sqlite transaction is active on "${this.name}".`,
          { connection: this.name },
        );
      }
      return this.#executeSqliteTopLevel(propagation, fn, signal);
    }

    // 4. 异步驱动（Bun.SQL Postgres / MySQL / SQLite 或其他 async 驱动）
    return this.#executeAsyncTopLevel(propagation, options.config, fn, signal);
  }

  async #executeSqliteTopLevel<T>(
    propagation: TransactionPropagation,
    fn: (tx: TDb) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const client = this.#sqliteClient!;
    const coordinator = getSqliteTurnCoordinator(client);
    return coordinator.runInTurn(
      this.name,
      this.#acquireTimeoutMs,
      async () => {
        const startedAt = Date.now();
        let rolledBackReason: "error" | "aborted" = "error";
        safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionStarted, {
          connection: this.name,
          propagation,
          depth: 0,
          timestamp: startedAt,
        });

        const localFrame: TransactionFrame = {
          tx: this.db,
          parent: undefined,
          depth: 0,
          afterCommit: [],
          sqlHandle: undefined,
          finished: false,
        };
        const nextStore: TransactionStore = {
          kind: "active",
          frame: localFrame,
          outerActive: true,
        };

        client.exec("BEGIN");
        try {
          const result = await this.#als.run(nextStore, () =>
            raceWithAbort(fn(this.db), signal, abortReason),
          );
          if (signal?.aborted) {
            rolledBackReason = "aborted";
            throw abortReason(signal);
          }
          client.exec("COMMIT");
          localFrame.finished = true;
          safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionCommitted, {
            connection: this.name,
            propagation,
            depth: 0,
            durationMs: Date.now() - startedAt,
            timestamp: Date.now(),
          });
          if (localFrame.afterCommit.length > 0) {
            await this.#runAfterCommit(localFrame.afterCommit);
          }
          return result;
        } catch (error) {
          if (isAbortError(error, signal)) rolledBackReason = "aborted";
          localFrame.finished = true;
          try {
            client.exec("ROLLBACK");
          } catch {
            /* 保留原始业务错误 */
          }
          safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionRolledBack, {
            connection: this.name,
            propagation,
            depth: 0,
            durationMs: Date.now() - startedAt,
            reason: rolledBackReason,
            timestamp: Date.now(),
          });
          throw error;
        }
      },
      (connectionName, timeoutMs) => new AcquireTimeoutError(connectionName, timeoutMs),
    );
  }

  async #executeSqliteSavepoint<T>(
    parent: TransactionFrame,
    fn: (tx: TDb) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const client = this.#sqliteClient!;
    const spName = `sunx_sp_${++this.#savepointSeq}`;
    const startedAt = Date.now();
    const depth = parent.depth + 1;
    let rolledBackReason: "error" | "aborted" = "error";

    safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionStarted, {
      connection: this.name,
      propagation: "nested",
      depth,
      timestamp: startedAt,
    });

    const localFrame: TransactionFrame = {
      tx: this.db,
      parent,
      depth,
      afterCommit: [],
      sqlHandle: undefined,
      finished: false,
    };
    const nextStore: TransactionStore = {
      kind: "active",
      frame: localFrame,
      outerActive: true,
    };

    client.exec(`SAVEPOINT ${spName}`);
    try {
      const result = await this.#als.run(nextStore, () =>
        raceWithAbort(fn(this.db), signal, abortReason),
      );
      if (signal?.aborted) {
        rolledBackReason = "aborted";
        throw abortReason(signal);
      }
      client.exec(`RELEASE SAVEPOINT ${spName}`);
      localFrame.finished = true;
      if (localFrame.afterCommit.length > 0) {
        parent.afterCommit.push(...localFrame.afterCommit);
      }
      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionCommitted, {
        connection: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      });
      return result;
    } catch (error) {
      if (isAbortError(error, signal)) rolledBackReason = "aborted";
      localFrame.finished = true;
      try {
        client.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        client.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        /* 保留原始业务错误 */
      }
      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionRolledBack, {
        connection: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        reason: rolledBackReason,
        timestamp: Date.now(),
      });
      throw error;
    }
  }

  async #executeAsyncTopLevel<T>(
    propagation: TransactionPropagation,
    config: unknown,
    fn: (tx: TDb) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const startedAt = Date.now();
    let rolledBackReason: "error" | "aborted" = "error";
    let localFrame: TransactionFrame | undefined;

    safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionStarted, {
      connection: this.name,
      propagation,
      depth: 0,
      timestamp: startedAt,
    });

    try {
      const runTx = (this.db as { transaction: (cb: any, cfg?: unknown) => Promise<T> })
        .transaction;
      const value = await runTx.call(
        this.db,
        async (rawTx: any) => {
          const sqlHandle = extractBunSqlHandle(rawTx);
          if (sqlHandle) txSqlHandles.set(rawTx, sqlHandle);
          const frame: TransactionFrame = {
            tx: rawTx,
            parent: undefined,
            depth: 0,
            afterCommit: [],
            sqlHandle,
            finished: false,
          };
          localFrame = frame;
          const nextStore: TransactionStore = {
            kind: "active",
            frame,
            outerActive: true,
          };
          try {
            const res = await this.#als.run(nextStore, () =>
              raceWithAbort(fn(rawTx), signal, abortReason),
            );
            if (signal?.aborted) {
              rolledBackReason = "aborted";
              throw abortReason(signal);
            }
            return res;
          } catch (err) {
            if (isAbortError(err, signal)) rolledBackReason = "aborted";
            throw err;
          } finally {
            frame.finished = true;
          }
        },
        config,
      );

      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionCommitted, {
        connection: this.name,
        propagation,
        depth: 0,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      });
      if (localFrame && localFrame.afterCommit.length > 0) {
        await this.#runAfterCommit(localFrame.afterCommit);
      }
      return value;
    } catch (error) {
      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionRolledBack, {
        connection: this.name,
        propagation,
        depth: 0,
        durationMs: Date.now() - startedAt,
        reason: rolledBackReason,
        timestamp: Date.now(),
      });
      throw error;
    }
  }

  async #executeAsyncNested<T>(
    parent: TransactionFrame,
    fn: (tx: TDb) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const startedAt = Date.now();
    const depth = parent.depth + 1;
    let rolledBackReason: "error" | "aborted" = "error";
    let localFrame: TransactionFrame | undefined;

    safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionStarted, {
      connection: this.name,
      propagation: "nested",
      depth,
      timestamp: startedAt,
    });

    try {
      const value = await (parent.tx as { transaction: (cb: any) => Promise<T> }).transaction(
        async (rawTx: any) => {
          const sqlHandle = extractBunSqlHandle(rawTx) ?? parent.sqlHandle;
          if (sqlHandle) txSqlHandles.set(rawTx, sqlHandle);
          const frame: TransactionFrame = {
            tx: rawTx,
            parent,
            depth,
            afterCommit: [],
            sqlHandle,
            finished: false,
          };
          localFrame = frame;
          const nextStore: TransactionStore = {
            kind: "active",
            frame,
            outerActive: true,
          };
          try {
            const res = await this.#als.run(nextStore, () =>
              raceWithAbort(fn(rawTx), signal, abortReason),
            );
            if (signal?.aborted) {
              rolledBackReason = "aborted";
              throw abortReason(signal);
            }
            return res;
          } catch (err) {
            if (isAbortError(err, signal)) rolledBackReason = "aborted";
            throw err;
          } finally {
            frame.finished = true;
          }
        },
      );

      if (localFrame && localFrame.afterCommit.length > 0) {
        parent.afterCommit.push(...localFrame.afterCommit);
      }
      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionCommitted, {
        connection: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      });
      return value;
    } catch (error) {
      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionRolledBack, {
        connection: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        reason: rolledBackReason,
        timestamp: Date.now(),
      });
      throw error;
    }
  }

  async #runAfterCommit(callbacks: readonly AfterCommitCallback[]): Promise<void> {
    for (const cb of callbacks) {
      await this.#runSingleAfterCommit(cb);
    }
  }

  async #runSingleAfterCommit(callback: AfterCommitCallback): Promise<void> {
    try {
      await callback();
    } catch (error) {
      const message = errorMessage(error);
      safeLog(() =>
        this.#logger?.error(`Drizzle afterCommit callback failed on "${this.name}".`, error, {
          event: DRIZZLE_EVENTS.TransactionAfterCommitFailed,
          connection: this.name,
        }),
      );
      safeEmit(this.#eventBus, DRIZZLE_EVENTS.TransactionAfterCommitFailed, {
        connection: this.name,
        message,
        timestamp: Date.now(),
      });
    }
  }
}
