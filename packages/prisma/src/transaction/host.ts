import { errorMessage, raceWithAbort } from "@sunxjs/core/internal";
import { AsyncLocalStorage } from "node:async_hooks";
import type { EventBus, Logger } from "@sunxjs/core";
import { PrismaTransactionError, TransactionFinishedError } from "../errors.ts";
import { PRISMA_EVENTS, type TransactionPropagation } from "../events.ts";
import type {
  PrismaClientLike,
  PrismaTxConfig,
  PrismaTransactionOptions,
  AfterCommitCallback,
  TransactionFrame,
  TransactionStore,
} from "./types.ts";
import { safeEmit, safeLog } from "./diagnostics.ts";
import { abortReason, isAbortError } from "./abort.ts";

const VALID_PROPAGATIONS = new Set<TransactionPropagation>(["required", "nested", "requiresNew"]);

/**
 * 基于 `AsyncLocalStorage` 的 Prisma 8 交互式事务宿主。
 *
 * - `host.client`：原始 Prisma 8 客户端（非代理）；
 * - `host.tx`：活跃事务内返回当前 `TransactionContext`，否则返回 `host.client`；
 * - `host.withTransaction()`：支持 `required` / `nested`（savepoint）/ `requiresNew`、`afterCommit()`、`AbortSignal` 回滚；
 * - `host.withoutTransaction()`：临时脱离当前事务上下文，使回调内操作回落到 `host.client`。
 */
export class PrismaTransactionHost<TClient extends object = any> {
  readonly name: string;
  readonly client: TClient;
  readonly #logger: Logger | undefined;
  readonly #eventBus: EventBus | undefined;
  readonly #als = new AsyncLocalStorage<TransactionStore>();
  readonly #signalAls = new AsyncLocalStorage<AbortSignal>();

  constructor(
    client: TClient,
    name: string,
    options: {
      readonly logger?: Logger;
      readonly eventBus?: EventBus;
    } = {},
  ) {
    this.client = client;
    this.name = name;
    this.#logger = options.logger;
    this.#eventBus = options.eventBus;
  }

  /** 当前活跃事务上下文；无活跃事务或处于 `withoutTransaction()` 内时返回 `host.client`。 */
  get tx(): TClient {
    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame && !store.frame.finished) {
      return store.frame.tx as TClient;
    }
    return this.client;
  }

  /** 当前异步调用链是否存在活跃事务。 */
  isTransactionActive(): boolean {
    const store = this.#als.getStore();
    return Boolean(store?.kind === "active" && store.frame && !store.frame.finished);
  }

  /** 在异步调用链中绑定默认的取消信号，供其内 `withTransaction()` / `@Transactional()` 自动继承。 */
  runWithSignal<T>(signal: AbortSignal, fn: () => T): T {
    return this.#signalAls.run(signal, fn);
  }

  /** 临时脱离当前事务上下文，回调内注入的客户端回到顶层 `host.client`。 */
  withoutTransaction<T>(fn: () => T): T {
    return this.#als.run({ kind: "bypass", frame: undefined }, fn);
  }

  /** 注册仅在最外层事务提交成功后触发的回调；在回滚的 savepoint 上注册的回调会被丢弃。 */
  afterCommit(callback: AfterCommitCallback): void {
    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame) {
      if (store.frame.finished) {
        throw new TransactionFinishedError(
          `Cannot register afterCommit() on a finished transaction for Prisma client "${this.name}".`,
          { connection: this.name },
        );
      }
      store.frame.afterCommit.push(callback);
      return;
    }
    // 事务外或 withoutTransaction() 中立即执行（同步/异步均隔离异常）
    void this.#runSingleAfterCommit(callback);
  }

  /** 在事务上下文中执行异步回调。 */
  withTransaction<T>(fn: (tx: any) => PromiseLike<T>): Promise<T>;
  withTransaction<T>(
    options: PrismaTransactionOptions<PrismaTxConfig<TClient>>,
    fn: (tx: any) => PromiseLike<T>,
  ): Promise<T>;
  withTransaction<T>(
    optionsOrFn: PrismaTransactionOptions<PrismaTxConfig<TClient>> | ((tx: any) => PromiseLike<T>),
    maybeFn?: (tx: any) => PromiseLike<T>,
  ): Promise<T> {
    const options: PrismaTransactionOptions<PrismaTxConfig<TClient>> =
      typeof optionsOrFn === "function" ? {} : optionsOrFn;
    const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
    if (typeof fn !== "function") {
      return Promise.reject(
        new PrismaTransactionError("withTransaction() requires a callback function.", {
          connection: this.name,
        }),
      );
    }

    const propagation = options.propagation ?? "required";
    if (!VALID_PROPAGATIONS.has(propagation)) {
      return Promise.reject(
        new PrismaTransactionError(
          `Invalid transaction propagation "${String(propagation)}". Expected "required", "nested", or "requiresNew".`,
          { connection: this.name },
        ),
      );
    }

    const cancellable = options.cancellable !== false;
    const signal = cancellable ? (options.signal ?? this.#signalAls.getStore()) : undefined;
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }

    const store = this.#als.getStore();
    if (store?.kind === "active" && store.frame?.finished) {
      return Promise.reject(
        new TransactionFinishedError(
          `Cannot start a transaction from a finished transaction context on Prisma client "${this.name}".`,
          { connection: this.name },
        ),
      );
    }

    const activeFrame = store?.kind === "active" ? store.frame : undefined;

    // 1. required：已有活跃事务时直接加入
    if (propagation === "required" && activeFrame) {
      if (options.config !== undefined) {
        return Promise.reject(
          new PrismaTransactionError(
            `Cannot pass transaction config when joining an active transaction on Prisma client "${this.name}".`,
            { connection: this.name },
          ),
        );
      }
      return Promise.resolve(fn(activeFrame.tx));
    }

    // 2. nested：已有活跃事务时调用 tx.transaction() 开启 savepoint
    if (propagation === "nested" && activeFrame) {
      if (options.config !== undefined) {
        return Promise.reject(
          new PrismaTransactionError(
            `Cannot pass transaction config on a nested savepoint transaction on Prisma client "${this.name}".`,
            { connection: this.name },
          ),
        );
      }
      return this.#executeNested(activeFrame, fn, signal);
    }

    // 3. 顶层事务（或 requiresNew）
    return this.#executeTopLevel(propagation, options.config, fn, signal);
  }

  async #executeTopLevel<T>(
    propagation: TransactionPropagation,
    config: unknown,
    fn: (tx: any) => PromiseLike<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const client = this.client as PrismaClientLike;
    if (typeof client.transaction !== "function") {
      throw new PrismaTransactionError(
        `Prisma client "${this.name}" does not implement transaction().`,
        { connection: this.name },
      );
    }

    const startedAt = Date.now();
    let rolledBackReason: "error" | "aborted" = "error";
    let committedFrame: TransactionFrame | undefined;
    safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionStarted, {
      connection: this.name,
      propagation,
      depth: 0,
      timestamp: startedAt,
    });

    try {
      const runCallback = async (tx: any): Promise<T> => {
        const localFrame: TransactionFrame = {
          tx,
          parent: undefined,
          depth: 0,
          afterCommit: [],
          finished: false,
        };
        committedFrame = localFrame;
        try {
          const result = await this.#als.run({ kind: "active", frame: localFrame }, () =>
            raceWithAbort(Promise.resolve(fn(tx)), signal, abortReason),
          );
          if (signal?.aborted) {
            rolledBackReason = "aborted";
            throw abortReason(signal);
          }
          return result;
        } catch (error) {
          if (isAbortError(error, signal)) rolledBackReason = "aborted";
          localFrame.finished = true;
          throw error;
        } finally {
          // 回调退出后立即标记结束，避免延迟微任务误用旧帧
          if (signal?.aborted) localFrame.finished = true;
        }
      };

      const result =
        config !== undefined
          ? await client.transaction(runCallback, config)
          : await client.transaction(runCallback);

      if (committedFrame) {
        committedFrame.finished = true;
      }
      safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionCommitted, {
        connection: this.name,
        propagation,
        depth: 0,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      });
      if (committedFrame && committedFrame.afterCommit.length > 0) {
        await this.#runAfterCommit(committedFrame.afterCommit);
      }
      return result;
    } catch (error) {
      if (committedFrame) {
        committedFrame.finished = true;
      }
      if (isAbortError(error, signal)) rolledBackReason = "aborted";
      safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionRolledBack, {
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

  async #executeNested<T>(
    parent: TransactionFrame,
    fn: (tx: any) => PromiseLike<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const parentTx = parent.tx as {
      transaction?: <R>(cb: (tx: any) => PromiseLike<R>) => Promise<R>;
    };
    if (typeof parentTx.transaction !== "function") {
      throw new PrismaTransactionError(
        `Current Prisma transaction context on "${this.name}" does not support nested savepoints (tx.transaction()).`,
        { connection: this.name },
      );
    }

    const depth = parent.depth + 1;
    const startedAt = Date.now();
    let rolledBackReason: "error" | "aborted" = "error";
    let localFrame: TransactionFrame | undefined;
    safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionStarted, {
      connection: this.name,
      propagation: "nested",
      depth,
      timestamp: startedAt,
    });

    try {
      const result = await parentTx.transaction(async (nestedTx) => {
        localFrame = {
          tx: nestedTx,
          parent,
          depth,
          afterCommit: [],
          finished: false,
        };
        try {
          const out = await this.#als.run({ kind: "active", frame: localFrame }, () =>
            raceWithAbort(Promise.resolve(fn(nestedTx)), signal, abortReason),
          );
          if (signal?.aborted) {
            rolledBackReason = "aborted";
            throw abortReason(signal);
          }
          return out;
        } catch (error) {
          if (isAbortError(error, signal)) rolledBackReason = "aborted";
          localFrame.finished = true;
          throw error;
        }
      });

      if (localFrame) {
        localFrame.finished = true;
        if (localFrame.afterCommit.length > 0) {
          parent.afterCommit.push(...localFrame.afterCommit);
        }
      }
      safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionCommitted, {
        connection: this.name,
        propagation: "nested",
        depth,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      });
      return result;
    } catch (error) {
      if (localFrame) {
        localFrame.finished = true;
      }
      if (isAbortError(error, signal)) rolledBackReason = "aborted";
      safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionRolledBack, {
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

  async #runSingleAfterCommit(cb: AfterCommitCallback): Promise<void> {
    try {
      await cb();
    } catch (error) {
      const message = errorMessage(error);
      safeLog(() =>
        this.#logger?.error(`Prisma afterCommit callback failed on "${this.name}": ${message}`, {
          event: PRISMA_EVENTS.TransactionAfterCommitFailed,
          connection: this.name,
          error,
        }),
      );
      safeEmit(this.#eventBus, PRISMA_EVENTS.TransactionAfterCommitFailed, {
        connection: this.name,
        message,
        timestamp: Date.now(),
      });
    }
  }
}
