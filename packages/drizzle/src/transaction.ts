import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "bun:sqlite";
import type { EventBus, Logger } from "@sunxjs/core";
import type { AfterCommitCallback } from "@sunxjs/sql";
import { SQL } from "bun";
import {
  AcquireTimeoutError,
  DrizzleTransactionError,
  NoTransactionError,
  TransactionFinishedError,
} from "./errors.ts";
import { DRIZZLE_EVENTS, type TransactionPropagation } from "./events.ts";
import { getSqliteTurnCoordinator } from "./sqlite-turns.ts";

export type { AfterCommitCallback };

export type DrizzleTxConfig<TDb> = TDb extends {
  transaction: (fn: any, config?: infer TConfig) => any;
}
  ? TConfig
  : unknown;

export interface DrizzleTransactionOptions<TConfig = unknown> {
  /** 传播语义：默认 `"required"`（加入或新建）。 */
  readonly propagation?: TransactionPropagation;
  /** 透传给 Drizzle `db.transaction(fn, config)` 的配置；仅新建事务时允许传入。 */
  readonly config?: TConfig;
  /** 当关联 `AbortSignal` 触发时是否回滚，默认 `true`。 */
  readonly cancellable?: boolean;
  /** 可选外部取消信号（优先级高于 `host.runWithSignal()`）。 */
  readonly signal?: AbortSignal;
}

export interface DrizzleTransactionalOptions<
  TConfig = unknown,
> extends DrizzleTransactionOptions<TConfig> {
  /** 目标数据库名称，默认 `"default"`。 */
  readonly connection?: string;
}

interface TransactionFrame {
  readonly tx: any;
  readonly parent: TransactionFrame | undefined;
  readonly depth: number;
  readonly afterCommit: AfterCommitCallback[];
  readonly sqlHandle: SQL | undefined;
  finished: boolean;
}

interface TransactionStore {
  readonly kind: "active" | "bypass";
  readonly frame: TransactionFrame | undefined;
  readonly outerActive: boolean;
}

const VALID_PROPAGATIONS = new Set<TransactionPropagation>(["required", "nested", "requiresNew"]);
const txSqlHandles = new WeakMap<object, SQL>();
const dbHosts = new WeakMap<object, DrizzleTransactionHost<any>>();

/** 从 Drizzle 的 `Bun.SQL` 事务（或被事务代理包裹的 `db`）中提取底层 `Bun.SQL` 事务句柄。 */
export function bunSqlOf(tx: unknown): SQL {
  if (!tx || (typeof tx !== "object" && typeof tx !== "function")) {
    throw new NoTransactionError("bunSqlOf() requires an active Drizzle Bun.SQL transaction.");
  }
  // 若传入的是 transactionAware() 代理后的 db，优先从其 host.sql 提取
  const host = dbHosts.get(tx);
  if (host) {
    return host.sql;
  }
  const registered = txSqlHandles.get(tx);
  if (registered) {
    return registered;
  }
  // 回退检查 Drizzle Bun.SQL 事务 session.client（注意：bun:sqlite 没有 Bun.SQL 句柄）
  const session = (tx as { session?: { client?: unknown } }).session;
  const client = session?.client;
  if (client instanceof SQL) {
    return client;
  }
  throw new NoTransactionError(
    "No Bun.SQL transaction handle is associated with the provided object. bun:sqlite and plain databases are not supported.",
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  if (error === signal.reason) return true;
  return error instanceof Error && error.name === "AbortError";
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(reason === undefined ? "Transaction aborted." : String(reason));
  err.name = "AbortError";
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 日志旁路异常隔离 */
  }
}

function safeEmit(
  eventBus: EventBus | undefined,
  event: string,
  payload: Record<string, unknown>,
): void {
  if (!eventBus) return;
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(event, Object.freeze(payload));
  } catch {
    /* 事件旁路异常隔离 */
  }
}

function isBunSqliteClient(value: unknown): value is Database {
  if (!value || typeof value !== "object") return false;
  const candidate = value as {
    query?: unknown;
    exec?: unknown;
    prepare?: unknown;
    close?: unknown;
  };
  return (
    !(value instanceof SQL) &&
    typeof candidate.exec === "function" &&
    typeof candidate.prepare === "function" &&
    typeof candidate.query === "function" &&
    typeof candidate.close === "function"
  );
}

/** 仅应始终从 `host.db`（而非活跃事务）读取的属性。 */
const DB_ONLY_PROPS = new Set<PropertyKey>(["$client", "$primary", "$replicas", "batch", "_"]);

/** 为 `db` 自身安装 `bun:sqlite` 异步回调守卫（不修改 Drizzle 原型）。 */
export function installSqliteSyncTransactionGuard<TDb extends object>(
  db: TDb,
  connectionName: string,
): TDb {
  const original = (db as { transaction?: (...args: unknown[]) => unknown }).transaction;
  if (typeof original !== "function") return db;

  Object.defineProperty(db, "transaction", {
    configurable: true,
    enumerable: false,
    writable: true,
    value(callback: (...args: unknown[]) => unknown, config?: unknown) {
      if (typeof callback !== "function") {
        return original.call(this, callback, config);
      }
      // 在 bun:sqlite 同步事务回调内若返回 Promise，立刻抛出并触发回滚
      const wrapped = (tx: unknown) => {
        const result = callback(tx);
        if (isPromiseLike(result)) {
          // 阻止未处理的 rejection
          void Promise.resolve(result).then(undefined, () => {});
          throw new DrizzleTransactionError(
            `Async callbacks are not supported in db.transaction() on bun:sqlite ("${connectionName}"). Use host.withTransaction() or @Transactional(), or run synchronous queries (.run()/.all()) before returning.`,
            { connection: connectionName },
          );
        }
        return result;
      };
      return original.call(this, wrapped, config);
    },
  });
  return db;
}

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
          const result = await this.#als.run(nextStore, () => raceWithAbort(fn(this.db), signal));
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
      const result = await this.#als.run(nextStore, () => raceWithAbort(fn(this.db), signal));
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
            const res = await this.#als.run(nextStore, () => raceWithAbort(fn(rawTx), signal));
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
            const res = await this.#als.run(nextStore, () => raceWithAbort(fn(rawTx), signal));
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
      const message = error instanceof Error ? error.message : String(error);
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

function extractBunSqlHandle(tx: unknown): SQL | undefined {
  if (!tx || typeof tx !== "object") return undefined;
  const client = (tx as { session?: { client?: unknown } }).session?.client;
  if (client instanceof SQL) return client;
  return undefined;
}

/**
 * 将 Drizzle 数据库包裹为事务感知 Proxy（保留 `instanceof`、键枚举与 `$client`）。
 * 可在测试中配合 `overrideProvider(getDrizzleToken())` 独立使用。
 */
export function transactionAware<TDb extends object>(
  db: TDb,
  host: DrizzleTransactionHost<TDb> = new DrizzleTransactionHost(db, "default"),
): TDb {
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (DB_ONLY_PROPS.has(prop)) {
        return Reflect.get(target, prop, target);
      }
      if (prop === "transaction" && !host.isBunSqlite) {
        return (fn: (tx: TDb) => Promise<unknown>, config?: unknown) => {
          const propagation = host.isTransactionActive() ? "nested" : "required";
          return host.withTransaction(
            {
              propagation,
              ...(config === undefined ? {} : { config: config as DrizzleTxConfig<TDb> }),
            },
            fn,
          );
        };
      }
      const current = host.tx;
      const value = Reflect.get(current, prop, current === target ? receiver : current);
      if (typeof value === "function" && current !== target) {
        return (value as (...args: unknown[]) => unknown).bind(current);
      }
      return value;
    },
  });
  dbHosts.set(proxy, host);
  return proxy;
}

export function getHostForWrappedDb(db: unknown): DrizzleTransactionHost<any> | undefined {
  if (!db || (typeof db !== "object" && typeof db !== "function")) return undefined;
  return dbHosts.get(db);
}
