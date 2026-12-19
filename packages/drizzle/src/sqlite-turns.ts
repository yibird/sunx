import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "bun:sqlite";
import { AcquireTimeoutError } from "./errors.ts";

interface Turn {
  readonly id: symbol;
}

interface Waiter {
  readonly acquire: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * 绑定在底层 `bun:sqlite` `Database` 实例上的事务串行协调器。
 * 多个数据库名或多个应用共享同一个 `Database` 时自动共享同一条 FIFO 队列。
 */
export class SqliteTurnCoordinator {
  readonly #als = new AsyncLocalStorage<Turn>();
  readonly #queue: Waiter[] = [];
  #active: Turn | undefined;

  hasCurrentTurn(): boolean {
    const store = this.#als.getStore();
    return store !== undefined && store === this.#active;
  }

  isBusy(): boolean {
    return this.#active !== undefined;
  }

  async runInTurn<T>(connectionName: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
    if (this.hasCurrentTurn()) {
      return fn();
    }
    const turn = await this.#acquire(connectionName, timeoutMs);
    try {
      return await this.#als.run(turn, fn);
    } finally {
      this.#release(turn);
    }
  }

  #acquire(connectionName: string, timeoutMs: number): Promise<Turn> {
    if (this.#active === undefined && this.#queue.length === 0) {
      const turn: Turn = { id: Symbol("drizzle-sqlite-turn") };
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
          const turn: Turn = { id: Symbol("drizzle-sqlite-turn") };
          this.#active = turn;
          resolve(turn);
        },
      };

      if (Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const idx = this.#queue.indexOf(waiter);
          if (idx !== -1) this.#queue.splice(idx, 1);
          reject(new AcquireTimeoutError(connectionName, timeoutMs));
        }, timeoutMs);
        waiter.timer.unref?.();
      }

      this.#queue.push(waiter);
    });
  }

  #release(turn: Turn): void {
    if (this.#active !== turn) return;
    this.#active = undefined;
    const next = this.#queue.shift();
    if (next) next.acquire();
  }
}

const coordinators = new WeakMap<Database, SqliteTurnCoordinator>();

export function getSqliteTurnCoordinator(client: Database): SqliteTurnCoordinator {
  let coordinator = coordinators.get(client);
  if (!coordinator) {
    coordinator = new SqliteTurnCoordinator();
    coordinators.set(client, coordinator);
  }
  return coordinator;
}
