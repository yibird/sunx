import { errorMessage, raceWithAbort } from "@sunxjs/core/internal";
import { AsyncLocalStorage } from "node:async_hooks";
import type { EventBus, Logger } from "@sunxjs/core";
import type { DataSource, EntityManager, EntityTarget, Repository, TreeRepository } from "typeorm";
import type { IsolationLevel } from "typeorm/driver/types/IsolationLevel.js";
import { TransactionFinishedError, TypeOrmTransactionError } from "../errors.ts";
import { TYPEORM_EVENTS, type TransactionPropagation } from "../events.ts";
import { getSqliteCoordinator, isSqliteDataSource } from "../sqlite-turns.ts";
import type { RepositoryEntity } from "../tokens.ts";
import type {
  TransactionOptions,
  AfterCommitCallback,
  TransactionFrame,
  TransactionStore,
} from "./types.ts";
import { safeLog, safeEmit } from "./diagnostics.ts";
import { createGuardedManager, wrapDynamicRepository } from "./repository.ts";
import { isAbortError, abortReason } from "./abort.ts";

const VALID_PROPAGATIONS = new Set<TransactionPropagation>(["required", "nested", "requiresNew"]);
const VALID_ISOLATION_LEVELS = new Set<IsolationLevel>([
  "READ UNCOMMITTED",
  "READ COMMITTED",
  "REPEATABLE READ",
  "SERIALIZABLE",
  "SNAPSHOT",
]);

/**
 * 基于 `AsyncLocalStorage` 的 TypeORM 事务宿主。
 *
 * - `host.tx` 在事务内返回当前事务的 `EntityManager`（受 `TransactionFinishedError` 守卫保护），事务外返回 `dataSource.manager`；
 * - `host.getRepository(Entity)` 返回动态跟随当前事务的 `Repository` / `TreeRepository` 视图，`.extend()` 自定义仓储同样跟随事务；
 * - 支持 `required`、`nested`（savepoint）、`requiresNew` 三种传播语义及隔离级别校验；
 * - 支持 `afterCommit()`、`withoutTransaction()`、`isTransactionActive()` 与可取消 `AbortSignal`。
 */
export class TypeOrmTransactionHost {
  readonly name: string;
  readonly dataSource: DataSource;
  readonly #als = new AsyncLocalStorage<TransactionStore>();
  readonly #signalAls = new AsyncLocalStorage<AbortSignal>();
  readonly #logger: Logger | undefined;
  readonly #eventBus: EventBus | undefined;
  readonly #isSqlite: boolean;
  readonly #repoCache = new Map<unknown, Repository<any>>();

  constructor(
    dataSource: DataSource,
    name: string,
    options: { readonly logger?: Logger; readonly eventBus?: EventBus } = {},
  ) {
    this.dataSource = dataSource;
    this.name = name;
    this.#logger = options.logger;
    this.#eventBus = options.eventBus;
    this.#isSqlite = isSqliteDataSource(dataSource);
  }

  /** 当前活跃事务的 `EntityManager`；事务外返回 `dataSource.manager`。 */
  get tx(): EntityManager {
    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame) {
      if (store.frame.finished) {
        throw new TransactionFinishedError(
          `The transaction for DataSource "${this.name}" has already finished.`,
          { dataSource: this.name },
        );
      }
      return store.frame.guardedManager;
    }
    return this.dataSource.manager;
  }

  /** 当前异步上下文是否处于活跃事务中。 */
  isTransactionActive(): boolean {
    const store = this.#als.getStore();
    return store?.kind === "active" && store.frame !== undefined && !store.frame.finished;
  }

  /** 在当前异步上下文内绑定请求级 `AbortSignal`，供 `cancellable: true` 的事务自动感知取消。 */
  runWithSignal<T>(signal: AbortSignal, fn: () => T): T {
    return this.#signalAls.run(signal, fn);
  }

  /**
   * 获取动态跟随当前事务的 `Repository`（树实体 `@Tree()` 自动返回 `TreeRepository`）。
   * 同一实体的视图在同一宿主内复用；调用 `.extend(...)` 得到的自定义仓储也会自动跟随事务。
   */
  getRepository<TTarget extends EntityTarget<any>>(
    entity: TTarget,
  ): Repository<RepositoryEntity<TTarget>> {
    const cached = this.#repoCache.get(entity);
    if (cached) return cached as Repository<RepositoryEntity<TTarget>>;
    const isTree =
      this.dataSource.isInitialized &&
      this.dataSource.hasMetadata(entity) &&
      this.dataSource.getMetadata(entity).treeType !== undefined;
    const raw = isTree
      ? this.dataSource.getTreeRepository(entity)
      : this.dataSource.getRepository(entity);
    const wrapped = wrapDynamicRepository(raw, this);
    this.#repoCache.set(entity, wrapped);
    return wrapped as Repository<RepositoryEntity<TTarget>>;
  }

  /** 获取树实体的动态事务感知 `TreeRepository`。 */
  getTreeRepository<TTarget extends EntityTarget<any>>(
    entity: TTarget,
  ): TreeRepository<RepositoryEntity<TTarget>> {
    const raw = this.dataSource.getTreeRepository(entity);
    return wrapDynamicRepository(raw, this) as TreeRepository<RepositoryEntity<TTarget>>;
  }

  /** 清理仓储缓存（如数据源重建后）。 */
  clearRepositoryCache(): void {
    this.#repoCache.clear();
  }

  /**
   * 注册最外层事务成功提交后执行的回调。
   * - 嵌套 savepoint 回滚时，其内注册的回调会被丢弃；
   * - 若已无活跃事务：立即执行（若在已结束的事务上下文中调用则抛出 `TransactionFinishedError`）。
   */
  afterCommit(callback: AfterCommitCallback): void {
    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame) {
      if (store.frame.finished) {
        throw new TransactionFinishedError(
          `Cannot register afterCommit() on a finished transaction for DataSource "${this.name}".`,
          { dataSource: this.name },
        );
      }
      store.frame.afterCommit.push(callback);
      return;
    }
    void this.#runSingleAfterCommit(callback);
  }

  /**
   * 在临时脱离事务上下文中执行 `fn`（`host.tx` 回到 `dataSource.manager`）。
   * 注意：在 SQLite 单连接上，若外层已有活跃事务，其查询仍会落在外层物理连接上，
   * 且在其内部尝试开启新事务或 `requiresNew` 会抛出 `TypeOrmTransactionError`。
   */
  withoutTransaction<T>(fn: () => T): T {
    const current = this.#als.getStore();
    const outerActive =
      (current?.kind === "active" && current.frame !== undefined && !current.frame.finished) ||
      current?.outerActive === true;
    const bypass: TransactionStore = { kind: "bypass", frame: undefined, outerActive };
    return this.#als.run(bypass, fn);
  }

  /** 在事务中执行 `fn`（支持重载：`withTransaction(fn)` 与 `withTransaction(options, fn)`）。 */
  withTransaction<T>(fn: (manager: EntityManager) => Promise<T>): Promise<T>;
  withTransaction<T>(
    options: TransactionOptions,
    fn: (manager: EntityManager) => Promise<T>,
  ): Promise<T>;
  async withTransaction<T>(
    optionsOrFn: TransactionOptions | ((manager: EntityManager) => Promise<T>),
    maybeFn?: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    const options: TransactionOptions = typeof optionsOrFn === "function" ? {} : optionsOrFn;
    const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
    if (typeof fn !== "function") {
      throw new TypeOrmTransactionError("withTransaction() requires a callback function.", {
        dataSource: this.name,
      });
    }

    const propagation = options.propagation ?? "required";
    if (!VALID_PROPAGATIONS.has(propagation)) {
      throw new TypeOrmTransactionError(
        `Invalid transaction propagation "${String(propagation)}". Expected "required", "nested", or "requiresNew".`,
        { dataSource: this.name },
      );
    }

    const isolationLevel = options.isolationLevel;
    if (isolationLevel !== undefined && !VALID_ISOLATION_LEVELS.has(isolationLevel)) {
      throw new TypeOrmTransactionError(
        `Invalid transaction isolationLevel "${String(isolationLevel)}".`,
        {
          dataSource: this.name,
        },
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
        `Cannot start a transaction from a finished transaction context on DataSource "${this.name}".`,
        { dataSource: this.name },
      );
    }

    const activeFrame = store?.kind === "active" ? store.frame : undefined;

    // 1. required：若已有活跃事务则直接加入
    if (propagation === "required" && activeFrame) {
      if (isolationLevel !== undefined) {
        throw new TypeOrmTransactionError(
          `Cannot specify isolationLevel "${isolationLevel}" when joining an active transaction on DataSource "${this.name}".`,
          { dataSource: this.name },
        );
      }
      return fn(activeFrame.guardedManager);
    }

    // 2. nested：在活跃事务内开启 savepoint；无活跃事务时等同新建顶层事务
    if (propagation === "nested" && activeFrame) {
      if (isolationLevel !== undefined) {
        throw new TypeOrmTransactionError(
          `Cannot specify isolationLevel "${isolationLevel}" on a nested savepoint transaction on DataSource "${this.name}".`,
          { dataSource: this.name },
        );
      }
      return this.#executeNested(activeFrame, fn, signal);
    }

    // 3. SQLite 单连接保护：在活跃事务（或 withoutTransaction）内部拒绝 requiresNew / 顶层新事务
    if (this.#isSqlite && (propagation === "requiresNew" || store?.kind === "bypass")) {
      if (activeFrame || store?.outerActive) {
        throw new TypeOrmTransactionError(
          propagation === "requiresNew"
            ? `SQLite DataSource "${this.name}" uses a single connection and cannot execute propagation "requiresNew" inside an active transaction.`
            : `Cannot start a new transaction inside withoutTransaction() while an outer SQLite transaction is active on DataSource "${this.name}".`,
          { dataSource: this.name },
        );
      }
    }

    // 4. 开启新顶层事务（或非 SQLite 下的 requiresNew 独立连接事务）
    return this.#executeTopLevel(propagation, isolationLevel, fn, signal);
  }

  async #executeNested<T>(
    parent: TransactionFrame,
    fn: (manager: EntityManager) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const startedAt = Date.now();
    const depth = parent.depth + 1;
    safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionStarted, {
      dataSource: this.name,
      propagation: "nested",
      depth,
      timestamp: startedAt,
    });

    let frame: TransactionFrame | undefined;
    let rolledBackReason: "error" | "aborted" = "error";
    try {
      const value = await parent.rawManager.transaction(async (rawTxManager) => {
        const localFrame: TransactionFrame = {
          manager: rawTxManager,
          rawManager: rawTxManager,
          guardedManager: createGuardedManager(rawTxManager, () => localFrame.finished, this.name),
          parent,
          depth,
          afterCommit: [],
          finished: false,
        };
        frame = localFrame;

        const nextStore: TransactionStore = {
          kind: "active",
          frame: localFrame,
          outerActive: true,
        };

        try {
          const result = await this.#als.run(nextStore, () =>
            raceWithAbort(fn(localFrame.guardedManager), signal, abortReason),
          );
          if (signal?.aborted) {
            rolledBackReason = "aborted";
            throw abortReason(signal);
          }
          return result;
        } catch (err) {
          if (isAbortError(err, signal)) rolledBackReason = "aborted";
          throw err;
        } finally {
          localFrame.finished = true;
        }
      });

      // savepoint 提交成功：将回调提升到父帧，等最外层提交后统一执行
      if (frame && (frame as TransactionFrame).afterCommit.length > 0) {
        parent.afterCommit.push(...(frame as TransactionFrame).afterCommit);
      }

      safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionCommitted, {
        dataSource: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      });
      return value;
    } catch (error) {
      safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionRolledBack, {
        dataSource: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        reason: rolledBackReason,
        timestamp: Date.now(),
      });
      throw error;
    }
  }

  async #executeTopLevel<T>(
    propagation: TransactionPropagation,
    isolationLevel: IsolationLevel | undefined,
    fn: (manager: EntityManager) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const startedAt = Date.now();
    const runTx = async (): Promise<T> => {
      safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionStarted, {
        dataSource: this.name,
        propagation,
        ...(isolationLevel === undefined ? {} : { isolationLevel }),
        depth: 0,
        timestamp: startedAt,
      });

      let frame: TransactionFrame | undefined;
      let rolledBackReason: "error" | "aborted" = "error";

      try {
        const executeBody = async (rawTxManager: EntityManager): Promise<T> => {
          const localFrame: TransactionFrame = {
            manager: rawTxManager,
            rawManager: rawTxManager,
            guardedManager: createGuardedManager(
              rawTxManager,
              () => localFrame.finished,
              this.name,
            ),
            parent: undefined,
            depth: 0,
            afterCommit: [],
            finished: false,
          };
          frame = localFrame;

          const nextStore: TransactionStore = {
            kind: "active",
            frame: localFrame,
            outerActive: true,
          };

          try {
            const result = await this.#als.run(nextStore, () =>
              raceWithAbort(fn(localFrame.guardedManager), signal, abortReason),
            );
            if (signal?.aborted) {
              rolledBackReason = "aborted";
              throw abortReason(signal);
            }
            return result;
          } catch (err) {
            if (isAbortError(err, signal)) rolledBackReason = "aborted";
            throw err;
          } finally {
            localFrame.finished = true;
          }
        };

        const value =
          isolationLevel !== undefined
            ? await this.dataSource.transaction(isolationLevel, executeBody)
            : await this.dataSource.transaction(executeBody);

        safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionCommitted, {
          dataSource: this.name,
          propagation,
          depth: 0,
          durationMs: Date.now() - startedAt,
          timestamp: Date.now(),
        });

        // 在事务已提交且已退出事务 ALS 后依次执行 afterCommit 回调
        if (frame && (frame as TransactionFrame).afterCommit.length > 0) {
          await this.#runAfterCommitCallbacks((frame as TransactionFrame).afterCommit);
        }

        return value;
      } catch (error) {
        safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionRolledBack, {
          dataSource: this.name,
          propagation,
          depth: 0,
          durationMs: Date.now() - startedAt,
          reason: rolledBackReason,
          timestamp: Date.now(),
        });
        throw error;
      }
    };

    const coordinator = this.#isSqlite ? getSqliteCoordinator(this.dataSource) : undefined;
    if (coordinator) {
      return coordinator.runInTurn(runTx);
    }
    return runTx();
  }

  async #runAfterCommitCallbacks(callbacks: readonly AfterCommitCallback[]): Promise<void> {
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
        this.#logger?.error(`TypeORM afterCommit callback failed on "${this.name}".`, error, {
          event: TYPEORM_EVENTS.TransactionAfterCommitFailed,
          dataSource: this.name,
        }),
      );
      safeEmit(this.#eventBus, TYPEORM_EVENTS.TransactionAfterCommitFailed, {
        dataSource: this.name,
        message,
        timestamp: Date.now(),
      });
    }
  }
}
