import { AsyncLocalStorage } from "node:async_hooks";
import type { EventBus, Logger } from "@sunxjs/core";
import type { DataSource, EntityManager, EntityTarget, Repository, TreeRepository } from "typeorm";
import type { IsolationLevel } from "typeorm/driver/types/IsolationLevel.js";
import { TransactionFinishedError, TypeOrmTransactionError } from "./errors.ts";
import { TYPEORM_EVENTS, type TransactionPropagation } from "./events.ts";
import { getSqliteCoordinator, isSqliteDataSource } from "./sqlite-turns.ts";
import type { RepositoryEntity } from "./tokens.ts";

export interface TransactionOptions {
  /** 事务传播语义：默认 `"required"`（加入当前事务或新建事务）。 */
  readonly propagation?: TransactionPropagation;
  /** 事务隔离级别；仅在新建事务时生效，加入或嵌套 savepoint 时传值会直接报错。 */
  readonly isolationLevel?: IsolationLevel;
  /** 当关联的 `AbortSignal` 触发时是否自动回滚，默认 `true`。 */
  readonly cancellable?: boolean;
  /** 可选外部中止信号（优先级高于 `host.runWithSignal()` 绑定的信号）。 */
  readonly signal?: AbortSignal;
}

export interface TransactionalOptions extends TransactionOptions {
  /** 目标数据源名称，默认 `"default"`。 */
  readonly dataSource?: string;
}

export type AfterCommitCallback = () => void | Promise<void>;

interface TransactionFrame {
  readonly manager: EntityManager;
  readonly rawManager: EntityManager;
  readonly guardedManager: EntityManager;
  readonly parent: TransactionFrame | undefined;
  readonly depth: number;
  readonly afterCommit: AfterCommitCallback[];
  finished: boolean;
}

interface TransactionStore {
  readonly kind: "active" | "bypass";
  readonly frame: TransactionFrame | undefined;
  /** 保留外层是否处于活跃事务，用于 SQLite 上禁止 `withoutTransaction()` 内开启新事务或 `requiresNew`。 */
  readonly outerActive: boolean;
}

const VALID_PROPAGATIONS = new Set<TransactionPropagation>(["required", "nested", "requiresNew"]);
const VALID_ISOLATION_LEVELS = new Set<IsolationLevel>([
  "READ UNCOMMITTED",
  "READ COMMITTED",
  "REPEATABLE READ",
  "SERIALIZABLE",
  "SNAPSHOT",
]);

function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 日志旁路异常隔离 */
  }
}

function safeEmit(eventBus: EventBus | undefined, event: string, payload: unknown): void {
  if (!eventBus) return;
  try {
    (eventBus as EventBus<Record<string, unknown>>).emit(
      event,
      Object.freeze(payload as Record<string, unknown>),
    );
  } catch {
    /* 事件旁路异常隔离 */
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 包装事务 `EntityManager`：事务提交或回滚后继续调用任何方法都会抛出 `TransactionFinishedError`。 */
function createGuardedManager(
  rawManager: EntityManager,
  isFinished: () => boolean,
  dataSourceName: string,
): EntityManager {
  return new Proxy(rawManager, {
    get(target, prop, receiver) {
      if (isFinished()) {
        throw new TransactionFinishedError(
          `Cannot access "${String(prop)}" on a transaction EntityManager after the transaction has finished.`,
          { dataSource: dataSourceName },
        );
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          if (isFinished()) {
            throw new TransactionFinishedError(
              `Cannot call "${String(prop)}" on a transaction EntityManager after the transaction has finished.`,
              { dataSource: dataSourceName },
            );
          }
          return (value as (...inner: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
}

function wrapDynamicRepository<TRepo extends object>(
  baseRepo: TRepo,
  host: TypeOrmTransactionHost,
): TRepo {
  return new Proxy(baseRepo, {
    get(target, prop, receiver) {
      if (prop === "manager") {
        return host.tx;
      }
      if (prop === "queryRunner") {
        return host.tx.queryRunner;
      }
      if (prop === "extend") {
        const origExtend = Reflect.get(target, "extend", target) as (
          customs: Record<string, unknown>,
        ) => TRepo;
        return (customs: Record<string, unknown>) => {
          const extended = origExtend.call(target, customs);
          return wrapDynamicRepository(extended, host);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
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
    const onAbort = () => {
      reject(abortReason(signal));
    };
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
            raceWithAbort(fn(localFrame.guardedManager), signal),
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
              raceWithAbort(fn(localFrame.guardedManager), signal),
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
