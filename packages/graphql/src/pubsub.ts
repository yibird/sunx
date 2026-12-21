export interface PubSubOptions {
  /** 单个订阅者的有界队列上限；超出后按丢弃最旧消息处理，防止慢消费者拖垮内存。默认 `1024`。 */
  readonly maxQueueSize?: number;
}

interface Subscriber<T> {
  readonly queue: T[];
  readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }>;
  closed: boolean;
  readonly maxQueueSize: number;
}

/**
 * 类型安全的进程内发布/订阅器，支持慢消费者有界队列与 `AsyncIterable` 自动清理。
 */
export class PubSub<TEvents extends Record<string, any> = Record<string, any>> {
  readonly #channels = new Map<PropertyKey, Set<Subscriber<any>>>();
  readonly #maxQueueSize: number;

  constructor(options: PubSubOptions = {}) {
    const max = options.maxQueueSize ?? 1024;
    if (!Number.isInteger(max) || max <= 0) {
      throw new RangeError("PubSub maxQueueSize must be a positive integer.");
    }
    this.#maxQueueSize = max;
  }

  /** 向指定频道广播事件。 */
  publish<K extends keyof TEvents & string>(trigger: K, payload: TEvents[K]): void {
    const subs = this.#channels.get(trigger);
    if (!subs || subs.size === 0) return;

    for (const sub of subs) {
      if (sub.closed) continue;
      const waiter = sub.waiters.shift();
      if (waiter) {
        waiter.resolve({ value: payload, done: false });
        continue;
      }
      if (sub.queue.length >= sub.maxQueueSize) {
        sub.queue.shift();
      }
      sub.queue.push(payload);
    }
  }

  /** 订阅指定频道，返回可由 `return()` 优雅结束的 `AsyncIterableIterator`。 */
  subscribe<K extends keyof TEvents & string>(
    trigger: K,
    options?: { readonly signal?: AbortSignal },
  ): AsyncIterableIterator<TEvents[K]> {
    let subs = this.#channels.get(trigger);
    if (!subs) {
      subs = new Set();
      this.#channels.set(trigger, subs);
    }

    const sub: Subscriber<TEvents[K]> = {
      queue: [],
      waiters: [],
      closed: false,
      maxQueueSize: this.#maxQueueSize,
    };
    subs.add(sub);

    const close = (): void => {
      if (sub.closed) return;
      sub.closed = true;
      subs?.delete(sub);
      if (subs && subs.size === 0) {
        this.#channels.delete(trigger);
      }
      sub.queue.length = 0;
      while (sub.waiters.length > 0) {
        const waiter = sub.waiters.shift()!;
        waiter.resolve({ value: undefined, done: true });
      }
      options?.signal?.removeEventListener("abort", close);
    };

    if (options?.signal) {
      if (options.signal.aborted) {
        close();
      } else {
        options.signal.addEventListener("abort", close, { once: true });
      }
    }

    const iterator: AsyncIterableIterator<TEvents[K]> = {
      next(): Promise<IteratorResult<TEvents[K]>> {
        if (sub.queue.length > 0) {
          return Promise.resolve({ value: sub.queue.shift()!, done: false });
        }
        if (sub.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<TEvents[K]>>((resolve, reject) => {
          sub.waiters.push({ resolve, reject });
        });
      },
      return(): Promise<IteratorResult<TEvents[K]>> {
        close();
        return Promise.resolve({ value: undefined, done: true });
      },
      throw(err?: unknown): Promise<IteratorResult<TEvents[K]>> {
        close();
        return Promise.reject(err);
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    return iterator;
  }

  /** 当前活跃订阅者总数（用于监控/测试）。 */
  listenerCount(trigger?: keyof TEvents & string): number {
    if (trigger !== undefined) {
      return this.#channels.get(trigger)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.#channels.values()) total += set.size;
    return total;
  }

  /** 关闭所有频道与订阅者（停机时调用）。 */
  close(): void {
    for (const [, subs] of this.#channels) {
      for (const sub of [...subs]) {
        if (sub.closed) continue;
        sub.closed = true;
        sub.queue.length = 0;
        while (sub.waiters.length > 0) {
          sub.waiters.shift()!.resolve({ value: undefined, done: true });
        }
      }
      subs.clear();
    }
    this.#channels.clear();
  }
}
