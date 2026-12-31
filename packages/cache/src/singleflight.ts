import { AsyncLocalStorage } from "node:async_hooks";
import { CacheError } from "./errors.ts";

interface Flight {
  readonly result: Promise<unknown>;
  readonly dependencies: Set<Flight>;
}

/** 合并同一 Key 的回源任务，并跟踪任务间的等待关系。 */
export class Singleflight {
  readonly #inFlight = new Map<string, Flight>();
  readonly #activeFlight = new AsyncLocalStorage<Flight>();

  has(key: string): boolean {
    return this.#inFlight.has(key);
  }

  run<T>(key: string, factory: () => T | Promise<T>): Promise<T> {
    const parent = this.#activeFlight.getStore();
    const existing = this.#inFlight.get(key);
    if (existing) {
      const result = existing.result as Promise<T>;
      if (!parent) return result;
      if (this.#dependsOn(existing, parent)) {
        throw new CacheError(
          "Reentrant getOrSet detected for the same cache key or a dependency cycle.",
        );
      }
      parent.dependencies.add(existing);
      return result.finally(() => {
        parent.dependencies.delete(existing);
      });
    }

    const result = Promise.resolve()
      .then(() => this.#activeFlight.run(flight, factory))
      .finally(() => {
        if (this.#inFlight.get(key) === flight) this.#inFlight.delete(key);
        parent?.dependencies.delete(flight);
      });
    const flight: Flight = { result, dependencies: new Set() };
    parent?.dependencies.add(flight);
    this.#inFlight.set(key, flight);
    return result;
  }

  forget(key: string): void {
    this.#inFlight.delete(key);
  }

  clear(): void {
    this.#inFlight.clear();
  }

  #dependsOn(flight: Flight, target: Flight): boolean {
    const pending = [flight];
    const visited = new Set<Flight>();
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (current === target) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const dependency of current.dependencies) pending.push(dependency);
    }
    return false;
  }
}
