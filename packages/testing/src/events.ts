import { createEventBus, type EventBus, type EventMap } from "@sunxjs/core";
import { TestingAssertionError } from "./errors.ts";
import { isFunc, isNumber } from "@sunxjs/core/internal";

/** 单条已录制的 `EventBus` 事件记录。 */
export interface RecordedEvent<T = unknown> {
  readonly event: string;
  readonly payload: T;
  readonly timestamp: number;
  readonly sequence: number;
}

/** 包装 `EventBus` 的事件录制与断言工具。 */
export interface EventRecorder<Events extends object = EventMap> {
  /** 可直接传入 `createApp(..., { events: recorder.bus })` 的事件总线实例。 */
  readonly bus: EventBus<Events>;
  /** 返回全部已录制事件副本。 */
  all(): readonly RecordedEvent[];
  /** 返回总事件数，或指定事件名的触发次数。 */
  count(event?: keyof Events & string): number;
  /** 返回指定事件名的负载列表。 */
  of<K extends keyof Events & string>(event: K): readonly Events[K][];
  /** 返回指定事件名的完整记录列表。 */
  recordsOf<K extends keyof Events & string>(event: K): readonly RecordedEvent<Events[K]>[];
  /** 返回指定事件名（或全局）最近一条负载。 */
  last<K extends keyof Events & string>(event: K): Events[K] | undefined;
  last(): RecordedEvent | undefined;
  /** 判断指定事件是否至少触发过一次。 */
  has(event: keyof Events & string): boolean;
  /** 等待指定事件触发（若历史记录中已满足条件则立即返回）。 */
  waitFor<K extends keyof Events & string>(
    event: K,
    options?: {
      readonly timeout?: number;
      readonly predicate?: (payload: Events[K]) => boolean;
    },
  ): Promise<Events[K]>;
  /** 断言指定事件已触发（支持指定精确次数或谓词）。 */
  expectEmitted<K extends keyof Events & string>(
    event: K,
    countOrPredicate?: number | ((payload: Events[K]) => boolean),
  ): void;
  /** 断言指定事件从未触发。 */
  expectNotEmitted(event: keyof Events & string): void;
  /** 清空已录制历史并取消等待中的 `waitFor()`（不影响已有监听器）。 */
  clear(): void;
  /** 清空历史、取消等待中的 `waitFor()` 并移除底层事件总线监听器。 */
  dispose(): void;
}

/** 创建带历史录制与断言方法的 `EventBus` 包装器。传入已有 `EventBus` 时同步拦截其 `emit()` / `emitAsync()`，调用 `dispose()` 还原。 */
export function createEventRecorder<Events extends object = EventMap>(
  base?: EventBus<Events>,
): EventRecorder<Events> {
  const ownsBus = base === undefined;
  const inner = base ?? createEventBus<Events>();
  const records: RecordedEvent[] = [];
  const byEvent = new Map<string, RecordedEvent[]>();
  let seq = 0;

  const waiters = new Set<{
    readonly event: string;
    readonly predicate?: (payload: unknown) => boolean;
    readonly resolve: (payload: unknown) => void;
    readonly reject: (reason: unknown) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();

  const cancelWaiters = (reason: string): void => {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new TestingAssertionError(`${reason} while waiting for event "${waiter.event}".`, {
          expected: waiter.event,
        }),
      );
    }
    waiters.clear();
  };

  const record = (event: string, payload: unknown): void => {
    const entry: RecordedEvent = {
      event,
      payload,
      timestamp: Date.now(),
      sequence: ++seq,
    };
    records.push(entry);
    let bucket = byEvent.get(event);
    if (!bucket) {
      bucket = [];
      byEvent.set(event, bucket);
    }
    bucket.push(entry);
    for (const waiter of [...waiters]) {
      if (waiter.event !== event) continue;
      if (waiter.predicate && !waiter.predicate(payload)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(payload);
    }
  };

  let tappedBase = false;
  let restoreBase: (() => void) | undefined;
  if (!ownsBus) {
    const emitDesc = Object.getOwnPropertyDescriptor(inner, "emit");
    const emitAsyncDesc = Object.getOwnPropertyDescriptor(inner, "emitAsync");
    const canTapEmit =
      (!emitDesc || emitDesc.writable || emitDesc.configurable) &&
      (!emitAsyncDesc || emitAsyncDesc.writable || emitAsyncDesc.configurable) &&
      !Object.isFrozen(inner);
    if (canTapEmit) {
      const origEmit = inner.emit.bind(inner);
      const origEmitAsync = inner.emitAsync.bind(inner);
      const wrappedEmit: EventBus<Events>["emit"] = (event, payload) => {
        record(event, payload);
        origEmit(event, payload);
      };
      const wrappedEmitAsync: EventBus<Events>["emitAsync"] = async (event, payload) => {
        record(event, payload);
        await origEmitAsync(event, payload);
      };
      inner.emit = wrappedEmit;
      inner.emitAsync = wrappedEmitAsync;
      tappedBase = true;
      restoreBase = () => {
        if (inner.emit === wrappedEmit) {
          if (emitDesc) Object.defineProperty(inner, "emit", emitDesc);
          else delete (inner as Partial<EventBus<Events>>).emit;
        }
        if (inner.emitAsync === wrappedEmitAsync) {
          if (emitAsyncDesc) Object.defineProperty(inner, "emitAsync", emitAsyncDesc);
          else delete (inner as Partial<EventBus<Events>>).emitAsync;
        }
      };
    }
  }

  const bus: EventBus<Events> = {
    on: (event, handler) => inner.on(event, handler),
    once: (event, handler) => inner.once(event, handler),
    off: (event, handler) => inner.off(event, handler),
    emit(event, payload) {
      if (!tappedBase) record(event, payload);
      inner.emit(event, payload);
    },
    async emitAsync(event, payload) {
      if (!tappedBase) record(event, payload);
      await inner.emitAsync(event, payload);
    },
    clear() {
      inner.clear();
    },
  };

  const recordsOf = <K extends keyof Events & string>(event: K): RecordedEvent<Events[K]>[] =>
    [...(byEvent.get(event) ?? [])] as RecordedEvent<Events[K]>[];

  const clear = (): void => {
    records.length = 0;
    byEvent.clear();
    cancelWaiters("EventRecorder cleared");
  };

  return {
    bus,
    all: () => [...records],
    count(event) {
      if (event === undefined) return records.length;
      return byEvent.get(event)?.length ?? 0;
    },
    of: <K extends keyof Events & string>(event: K) =>
      (byEvent.get(event) ?? []).map((entry) => entry.payload as Events[K]),
    recordsOf,
    last(event?: string): any {
      if (event === undefined) return records[records.length - 1];
      const bucket = byEvent.get(event);
      return bucket && bucket.length > 0 ? bucket[bucket.length - 1]!.payload : undefined;
    },
    has(event) {
      return (byEvent.get(event)?.length ?? 0) > 0;
    },
    waitFor<K extends keyof Events & string>(
      event: K,
      options?: {
        readonly timeout?: number;
        readonly predicate?: (payload: Events[K]) => boolean;
      },
    ): Promise<Events[K]> {
      const predicate = options?.predicate;
      const bucket = byEvent.get(event);
      if (bucket) {
        for (const entry of bucket) {
          const payload = entry.payload as Events[K];
          if (!predicate || predicate(payload)) {
            return Promise.resolve(payload);
          }
        }
      }
      const timeout = options?.timeout ?? 2_000;
      return new Promise<Events[K]>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new TestingAssertionError(
              `Timed out after ${timeout}ms waiting for event "${event}".`,
              { expected: event },
            ),
          );
        }, timeout);
        timer.unref?.();
        const waiter = {
          event,
          predicate: predicate as ((payload: unknown) => boolean) | undefined,
          resolve: resolve as (payload: unknown) => void,
          reject,
          timer,
        };
        waiters.add(waiter);
      });
    },
    expectEmitted<K extends keyof Events & string>(
      event: K,
      countOrPredicate?: number | ((payload: Events[K]) => boolean),
    ): void {
      const matches = recordsOf(event);
      if (isNumber(countOrPredicate)) {
        if (matches.length !== countOrPredicate) {
          throw new TestingAssertionError(
            `Expected event "${event}" to be emitted ${countOrPredicate} time(s), but got ${matches.length}.`,
            { expected: countOrPredicate, actual: matches.length },
          );
        }
        return;
      }
      if (isFunc(countOrPredicate)) {
        if (!matches.some((entry) => countOrPredicate(entry.payload))) {
          throw new TestingAssertionError(
            `Expected event "${event}" to be emitted with a payload matching predicate (${matches.length} event(s) recorded).`,
            { expected: "matching payload", actual: matches.map((m) => m.payload) },
          );
        }
        return;
      }
      if (matches.length === 0) {
        throw new TestingAssertionError(
          `Expected event "${event}" to be emitted at least once, but it was not emitted.`,
          { expected: ">= 1", actual: 0 },
        );
      }
    },
    expectNotEmitted(event) {
      const matches = recordsOf(event);
      if (matches.length > 0) {
        throw new TestingAssertionError(
          `Expected event "${event}" not to be emitted, but it was emitted ${matches.length} time(s).`,
          { expected: 0, actual: matches.length },
        );
      }
    },
    clear,
    dispose() {
      cancelWaiters("EventRecorder disposed");
      records.length = 0;
      byEvent.clear();
      if (restoreBase) {
        restoreBase();
        restoreBase = undefined;
        tappedBase = false;
      } else if (ownsBus) {
        inner.clear();
      }
    },
  };
}
