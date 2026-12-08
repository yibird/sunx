import { AsyncLocalStorage } from "node:async_hooks";
import { CacheError } from "./errors.ts";

/**
 * 同进程、同 `Cache` 实例内的并发回源合并器（Singleflight）。
 *
 * 设计要点：
 * 1. 同一物理 Key 已有在途任务时，后续并发调用直接复用该 Promise，避免缓存击穿；
 * 2. 无论回源成功还是失败，任务结束后都会立即从在途表中移除（且只移除自身引用）；
 * 3. 写/删/范围失效/远端失效通过 `forget(key)` / `clear()` 主动摘除旧任务，
 *    防止失效后到达的新调用合并到过期回源 Promise 上；
 * 4. 使用 `AsyncLocalStorage` 追踪当前异步调用链中的在途任务集合，
 *    当检测到重入死锁（如 `A -> A` 或 `A -> B -> A`）时立即抛出 `CacheError` 而非永久挂起。
 */
export class Singleflight {
  readonly #inFlight = new Map<string, Promise<unknown>>();
  readonly #activeFlights = new AsyncLocalStorage<ReadonlySet<Promise<unknown>>>();

  /** 判断指定物理 Key 当前是否存在在途回源任务。 */
  has(key: string): boolean {
    return this.#inFlight.has(key);
  }

  /** 执行或复用指定物理 Key 的在途回源任务。 */
  run<T>(key: string, factory: () => T | Promise<T>): Promise<T> {
    const existing = this.#inFlight.get(key);
    if (existing) {
      // 仅当待复用的 Promise 正处于当前异步调用链中时才判定为重入死锁，无误报。
      if (this.#activeFlights.getStore()?.has(existing)) {
        throw new CacheError("Reentrant getOrSet detected for the same cache key.");
      }
      return existing as Promise<T>;
    }

    const parentFlights = this.#activeFlights.getStore();
    const currentFlights = new Set<Promise<unknown>>(parentFlights);
    let task!: Promise<T>;
    task = Promise.resolve()
      .then(() => this.#activeFlights.run(currentFlights, factory))
      .finally(() => {
        // 只有当前 Map 中仍是本任务时才删除，避免误删 forget() 后新建的继任任务。
        if (this.#inFlight.get(key) === task) this.#inFlight.delete(key);
      });
    currentFlights.add(task);
    this.#inFlight.set(key, task);
    return task;
  }

  /** 摘除指定物理 Key 的在途记录，使后续调用不再合并到旧任务上。 */
  forget(key: string): void {
    this.#inFlight.delete(key);
  }

  /** 清空全部在途记录（用于 pattern 删除、clear、重连及关闭场景）。 */
  clear(): void {
    this.#inFlight.clear();
  }
}
