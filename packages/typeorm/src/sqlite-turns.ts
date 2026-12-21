import { AsyncLocalStorage } from "node:async_hooks";
import type { DataSource, EntityManager, QueryRunner } from "typeorm";
import { AcquireTimeoutError, TypeOrmTransactionError } from "./errors.ts";

export const DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS = 30_000;

const SQLITE_DRIVER_TYPES = new Set(["better-sqlite3", "sqlite", "sqljs"]);

export function isSqliteDataSource(dataSource: DataSource): boolean {
  return SQLITE_DRIVER_TYPES.has(dataSource.options.type);
}

interface Turn {
  readonly manual: boolean;
  /** 仅用于 manual 事务（直接调用 queryRunner.startTransaction()），跟踪嵌套 savepoint 深度。 */
  manualDepth: number;
}

interface Waiter {
  readonly acquire: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * SQLite 单连接串行化协调器。
 *
 * TypeORM 的 SQLite 数据源始终复用同一条底层连接：
 * - 若两个并发请求同时开启事务，第二个会被误当成第一个的 savepoint；
 * - 若外部请求在活跃事务期间执行写入，会误落入该事务并在其回滚时一并丢失。
 *
 * 协调器按 FIFO 队列让事务、写入与外部查询轮流独占连接，并支持 `acquireTimeout`（默认 30s）超时快速失败。
 * 协调器挂在 `DataSource` 实例对应的 WeakMap 上，因此跨 `destroy()` / `initialize()` 依然保持队列完整性。
 */
export class SqliteTurnCoordinator {
  readonly dataSourceName: string;
  #timeoutMs: number;
  readonly #als = new AsyncLocalStorage<Turn>();
  readonly #queue: Waiter[] = [];
  #active: Turn | undefined;
  readonly #wrappedQueryRunners = new WeakSet<object>();
  readonly #wrappedManagers = new WeakSet<object>();
  #patchedDataSource = false;

  constructor(dataSourceName: string, timeoutMs: number = DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS) {
    this.dataSourceName = dataSourceName;
    this.#timeoutMs = timeoutMs;
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  setTimeoutMs(timeoutMs: number): void {
    this.#timeoutMs = timeoutMs;
  }

  /** 当前异步上下文是否正持有该协调器的作用域 turn。 */
  hasCurrentTurn(): boolean {
    const store = this.#als.getStore();
    return store !== undefined && store === this.#active;
  }

  /** 当前是否处于任何活跃 turn（含手动 `startTransaction()` 开启的 turn）。 */
  isBusy(): boolean {
    return this.#active !== undefined;
  }

  /** 获取独占 turn 并执行 `fn`；若当前异步上下文已持有该 turn 则直接重入。 */
  async runInTurn<T>(fn: () => Promise<T>): Promise<T> {
    if (this.hasCurrentTurn()) {
      return fn();
    }
    const turn = await this.#acquireTurn(false);
    try {
      return await this.#als.run(turn, fn);
    } finally {
      this.#releaseTurn(turn);
    }
  }

  /**
   * 仅在另一个作用域 turn 活跃时排队等待；
   * - 当前异步上下文持有 turn 时直接执行；
   * - 手动 `qr.startTransaction()` 开启的 turn 期间，直接 `qr.query()` 保持与原生 TypeORM 一致（避免自死锁）。
   */
  async runOutsideQuery<T>(fn: () => Promise<T>): Promise<T> {
    if (this.hasCurrentTurn()) return fn();
    if (this.#active === undefined && this.#queue.length === 0) return fn();
    if (this.#active?.manual) return fn();
    const turn = await this.#acquireTurn(false);
    try {
      return await this.#als.run(turn, fn);
    } finally {
      this.#releaseTurn(turn);
    }
  }

  /** 安装对 `DataSource`、`EntityManager` 及 `QueryRunner` 的透明拦截（幂等）。 */
  attach(dataSource: DataSource): void {
    if (!this.#patchedDataSource) {
      this.#patchedDataSource = true;
      const originalCreateQR = dataSource.createQueryRunner.bind(dataSource);
      dataSource.createQueryRunner = (...args: Parameters<DataSource["createQueryRunner"]>) => {
        const qr = originalCreateQR(...args);
        this.wrapQueryRunner(qr);
        return qr;
      };
    }

    if (dataSource.manager) {
      this.wrapManager(dataSource.manager);
    }
    const cachedQR = (dataSource.driver as { queryRunner?: QueryRunner } | undefined)?.queryRunner;
    if (cachedQR) {
      this.wrapQueryRunner(cachedQR);
    }
  }

  wrapManager(manager: EntityManager): void {
    if (this.#wrappedManagers.has(manager)) return;
    this.#wrappedManagers.add(manager);

    const wrapMethod = (methodName: "save" | "remove" | "softRemove" | "recover") => {
      const original = (manager[methodName] as (...args: unknown[]) => Promise<unknown>).bind(
        manager,
      );
      (manager as unknown as Record<string, unknown>)[methodName] = (...args: unknown[]) =>
        this.runInTurn(() => original(...args));
    };

    wrapMethod("save");
    wrapMethod("remove");
    wrapMethod("softRemove");
    wrapMethod("recover");

    const originalTx = manager.transaction.bind(manager);
    manager.transaction = ((...args: unknown[]) =>
      this.runInTurn(() =>
        (originalTx as (...inner: unknown[]) => Promise<unknown>)(...args),
      )) as EntityManager["transaction"];
  }

  wrapQueryRunner(qr: QueryRunner): void {
    if (this.#wrappedQueryRunners.has(qr)) return;
    this.#wrappedQueryRunners.add(qr);

    const originalStart = qr.startTransaction.bind(qr);
    const originalCommit = qr.commitTransaction.bind(qr);
    const originalRollback = qr.rollbackTransaction.bind(qr);
    const originalQuery = qr.query.bind(qr);

    qr.startTransaction = async (...args: Parameters<QueryRunner["startTransaction"]>) => {
      // 已在 scoped turn 内（如 withTransaction / manager.transaction），直接执行
      if (this.hasCurrentTurn()) {
        return originalStart(...args);
      }
      // 同一 manual turn 内嵌套 startTransaction（成为 savepoint）
      if (this.#active?.manual && qr.isTransactionActive) {
        this.#active.manualDepth += 1;
        try {
          return await originalStart(...args);
        } catch (err) {
          this.#active.manualDepth -= 1;
          throw err;
        }
      }
      // 开启新的 manual turn（一直持有至最外层 commit / rollback）
      const turn = await this.#acquireTurn(true);
      try {
        await originalStart(...args);
      } catch (err) {
        this.#releaseTurn(turn);
        throw err;
      }
    };

    qr.commitTransaction = async () => {
      try {
        return await originalCommit();
      } finally {
        this.#settleManualTurn();
      }
    };

    qr.rollbackTransaction = async () => {
      try {
        return await originalRollback();
      } finally {
        this.#settleManualTurn();
      }
    };

    qr.query = ((...args: Parameters<QueryRunner["query"]>) => {
      // 当事务已激活或处于当前/手动 turn 时直接执行，避免重入死锁
      if (this.hasCurrentTurn() || this.#active?.manual) {
        return originalQuery(...args);
      }
      if (this.#active === undefined && this.#queue.length === 0) {
        return originalQuery(...args);
      }
      return this.runOutsideQuery(() => originalQuery(...args));
    }) as QueryRunner["query"];
  }

  /** 在 `withoutTransaction()` 内尝试开启新事务或 `requiresNew` 时抛出明确错误。 */
  assertCanStartNestedOrNew(reason: string): void {
    if (this.#active !== undefined) {
      throw new TypeOrmTransactionError(reason, { dataSource: this.dataSourceName });
    }
  }

  #settleManualTurn(): void {
    const active = this.#active;
    if (!active?.manual) return;
    active.manualDepth -= 1;
    if (active.manualDepth <= 0) {
      this.#releaseTurn(active);
    }
  }

  #acquireTurn(manual: boolean): Promise<Turn> {
    if (this.#active === undefined && this.#queue.length === 0) {
      const turn: Turn = { manual, manualDepth: manual ? 1 : 0 };
      this.#active = turn;
      return Promise.resolve(turn);
    }

    return new Promise<Turn>((resolve, reject) => {
      const waiter: Waiter = {
        timer: undefined,
        acquire: () => {
          if (waiter.timer !== undefined) {
            clearTimeout(waiter.timer);
            waiter.timer = undefined;
          }
          const turn: Turn = { manual, manualDepth: manual ? 1 : 0 };
          this.#active = turn;
          resolve(turn);
        },
      };

      if (Number.isFinite(this.#timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const idx = this.#queue.indexOf(waiter);
          if (idx !== -1) this.#queue.splice(idx, 1);
          reject(new AcquireTimeoutError(this.dataSourceName, this.#timeoutMs));
        }, this.#timeoutMs);
        waiter.timer.unref?.();
      }

      this.#queue.push(waiter);
    });
  }

  #releaseTurn(turn: Turn): void {
    if (this.#active !== turn) return;
    this.#active = undefined;
    const next = this.#queue.shift();
    if (next) next.acquire();
  }
}

const coordinatorsByDataSource = new WeakMap<DataSource, SqliteTurnCoordinator>();

/** 获取或创建与指定 `DataSource` 绑定的 `SqliteTurnCoordinator`（跨 destroy/initialize 复用）。 */
export function getOrCreateSqliteCoordinator(
  dataSource: DataSource,
  name: string,
  timeoutMs: number = DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS,
): SqliteTurnCoordinator {
  let coordinator = coordinatorsByDataSource.get(dataSource);
  if (!coordinator) {
    coordinator = new SqliteTurnCoordinator(name, timeoutMs);
    coordinatorsByDataSource.set(dataSource, coordinator);
  } else {
    coordinator.setTimeoutMs(timeoutMs);
  }
  return coordinator;
}

export function getSqliteCoordinator(dataSource: DataSource): SqliteTurnCoordinator | undefined {
  return coordinatorsByDataSource.get(dataSource);
}
