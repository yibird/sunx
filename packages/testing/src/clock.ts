import { createToken } from "@sunxjs/core";
import { isPositiveInteger } from "@sunxjs/core/internal";
import { TestingError } from "./errors.ts";

/** 虚拟定时器句柄，兼容 `@sunxjs/queue` 的 `QueueTimerHandle`。 */
export interface TestTimerHandle {
  readonly id: number;
  unref(): TestTimerHandle;
}

/**
 * 统一虚拟时钟：
 * - 作为函数调用 `clock()` 兼容 `@sunxjs/cache` `MemoryStore({ clock })`；
 * - `.now()` 兼容 `@sunxjs/auth`、`@sunxjs/idempotency`、`@sunxjs/resilience`；
 * - `.now()` / `.monotonicNow()` / `.setTimeout()` / `.clearTimeout()` 兼容 `@sunxjs/queue` `QueueClock`。
 */
export interface TestClock {
  (): number;
  now(): number;
  monotonicNow(): number;
  date(): Date;
  setTimeout(callback: () => void, delayMs: number): TestTimerHandle;
  clearTimeout(handle: TestTimerHandle): void;
  setInterval(callback: () => void, intervalMs: number): TestTimerHandle;
  clearInterval(handle: TestTimerHandle): void;
  /** 推进虚拟时间指定毫秒数，并按到期顺序执行期间触发的虚拟定时器。 */
  advance(ms: number): number;
  /** 推进虚拟时间并在每个触发的定时器后刷新微任务队列。 */
  advanceAsync(ms: number): Promise<number>;
  /** 设置当前墙钟时间；若向前推进，同步推进单调时钟并执行到期定时器。 */
  set(time: number | Date): number;
  /** 仅执行下一个最早到期的定时器；无待执行定时器时返回 `false`。 */
  runNextTimer(): boolean;
  /** 持续执行全部待处理定时器，返回执行数量；超出上限抛出 `TestingError`。 */
  runAllTimers(maxIterations?: number): number;
  /** 持续执行全部待处理定时器并在每次触发后刷新微任务队列。 */
  runAllTimersAsync(maxIterations?: number): Promise<number>;
  /** 当前尚未触发的虚拟定时器数量。 */
  pendingTimers(): number;
  /** 重置时间并清空所有待执行定时器。 */
  reset(initialTime?: number | Date): void;
}

interface ScheduledTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly seq: number;
  readonly callback: () => void;
  readonly intervalMs?: number;
  cancelled: boolean;
}

function compareTimers(a: ScheduledTimer, b: ScheduledTimer): number {
  return a.dueAt !== b.dueAt ? a.dueAt - b.dueAt : a.seq - b.seq;
}

const flushMicrotasks = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const DEFAULT_INITIAL_TIME = 1_700_000_000_000;

function toEpochMs(input: number | Date): number {
  const value = input instanceof Date ? input.getTime() : input;
  if (!Number.isFinite(value)) {
    throw new TestingError(`TestClock received an invalid timestamp: ${String(input)}.`);
  }
  return value;
}

/** 默认提供给测试容器的统一虚拟时钟 DI Token。 */
export const TEST_CLOCK = createToken<TestClock>("sunx:testing:clock");

/** 创建可注入、可确定性推进的虚拟时钟实例。 */
export function createTestClock(initialTime: number | Date = DEFAULT_INITIAL_TIME): TestClock {
  let currentMs = toEpochMs(initialTime);
  let monotonicMs = 0;
  let nextId = 1;
  let nextSeq = 1;
  const timers = new Map<number, ScheduledTimer>();
  const heap: ScheduledTimer[] = [];

  const siftUp = (index: number): void => {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareTimers(heap[i]!, heap[parent]!) >= 0) break;
      const tmp = heap[i]!;
      heap[i] = heap[parent]!;
      heap[parent] = tmp;
      i = parent;
    }
  };

  const siftDown = (index: number): void => {
    let i = index;
    const size = heap.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;
      if (left < size && compareTimers(heap[left]!, heap[smallest]!) < 0) smallest = left;
      if (right < size && compareTimers(heap[right]!, heap[smallest]!) < 0) smallest = right;
      if (smallest === i) break;
      const tmp = heap[i]!;
      heap[i] = heap[smallest]!;
      heap[smallest] = tmp;
      i = smallest;
    }
  };

  const heapPush = (timer: ScheduledTimer): void => {
    heap.push(timer);
    siftUp(heap.length - 1);
  };

  const heapPop = (): ScheduledTimer | undefined => {
    if (heap.length === 0) return undefined;
    const root = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      siftDown(0);
    }
    return root;
  };

  const heapPeek = (): ScheduledTimer | undefined => {
    while (heap.length > 0 && heap[0]!.cancelled) {
      heapPop();
    }
    return heap[0];
  };

  const compactHeapIfNeeded = (): void => {
    if (heap.length <= 64 || heap.length <= timers.size * 2) return;
    heap.length = 0;
    for (const timer of timers.values()) {
      if (!timer.cancelled) heap.push(timer);
    }
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
      siftDown(i);
    }
  };

  const createHandle = (id: number): TestTimerHandle => {
    const handle: TestTimerHandle = {
      id,
      unref() {
        return handle;
      },
    };
    return handle;
  };

  const scheduleTimer = (
    id: number,
    callback: () => void,
    delayMs: number,
    intervalMs?: number,
  ): ScheduledTimer => {
    const timer: ScheduledTimer = {
      id,
      dueAt: monotonicMs + delayMs,
      seq: nextSeq++,
      callback,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      cancelled: false,
    };
    timers.set(id, timer);
    heapPush(timer);
    return timer;
  };

  const popAndFire = (next: ScheduledTimer): void => {
    heapPop();
    const delta = next.dueAt - monotonicMs;
    if (delta > 0) {
      monotonicMs = next.dueAt;
      currentMs += delta;
    }
    if (next.intervalMs !== undefined) {
      // 在执行回调前先重排下一次触发，使回调内 clearInterval(handle) 可立即取消新周期。
      scheduleTimer(next.id, next.callback, next.intervalMs, next.intervalMs);
    } else {
      timers.delete(next.id);
    }
    next.callback();
  };

  const fireDueTimers = (targetMonotonicMs: number): number => {
    let fired = 0;
    while (true) {
      const next = heapPeek();
      if (!next || next.dueAt > targetMonotonicMs) break;
      fired++;
      popAndFire(next);
    }
    const remaining = targetMonotonicMs - monotonicMs;
    if (remaining > 0) {
      monotonicMs = targetMonotonicMs;
      currentMs += remaining;
    }
    return fired;
  };

  const clockFn = (() => currentMs) as TestClock;

  clockFn.now = () => currentMs;
  clockFn.monotonicNow = () => monotonicMs;
  clockFn.date = () => new Date(currentMs);

  clockFn.setTimeout = (callback: () => void, delayMs: number): TestTimerHandle => {
    if (typeof callback !== "function") {
      throw new TypeError("TestClock.setTimeout requires a callback function.");
    }
    const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    const id = nextId++;
    scheduleTimer(id, callback, safeDelay);
    return createHandle(id);
  };

  clockFn.clearTimeout = (handle: TestTimerHandle): void => {
    if (!handle || typeof handle.id !== "number") return;
    const timer = timers.get(handle.id);
    if (timer) {
      timer.cancelled = true;
      timers.delete(handle.id);
      compactHeapIfNeeded();
    }
  };

  clockFn.setInterval = (callback: () => void, intervalMs: number): TestTimerHandle => {
    if (typeof callback !== "function") {
      throw new TypeError("TestClock.setInterval requires a callback function.");
    }
    const safeInterval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 1;
    const id = nextId++;
    scheduleTimer(id, callback, safeInterval, safeInterval);
    return createHandle(id);
  };

  clockFn.clearInterval = clockFn.clearTimeout;

  clockFn.advance = (ms: number): number => {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TestingError(
        `TestClock.advance() requires a non-negative finite number (received ${String(ms)}).`,
      );
    }
    fireDueTimers(monotonicMs + ms);
    return currentMs;
  };

  clockFn.advanceAsync = async (ms: number): Promise<number> => {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TestingError(
        `TestClock.advanceAsync() requires a non-negative finite number (received ${String(ms)}).`,
      );
    }
    const targetMonotonicMs = monotonicMs + ms;
    while (true) {
      await flushMicrotasks();
      const next = heapPeek();
      if (!next || next.dueAt > targetMonotonicMs) break;
      popAndFire(next);
    }
    const remaining = targetMonotonicMs - monotonicMs;
    if (remaining > 0) {
      monotonicMs = targetMonotonicMs;
      currentMs += remaining;
    }
    await flushMicrotasks();
    return currentMs;
  };

  clockFn.set = (time: number | Date): number => {
    const nextMs = toEpochMs(time);
    const delta = nextMs - currentMs;
    if (delta > 0) {
      fireDueTimers(monotonicMs + delta);
    } else {
      currentMs = nextMs;
    }
    return currentMs;
  };

  clockFn.runNextTimer = (): boolean => {
    const next = heapPeek();
    if (!next) return false;
    popAndFire(next);
    return true;
  };

  clockFn.runAllTimers = (maxIterations = 10_000): number => {
    if (!isPositiveInteger(maxIterations)) {
      throw new TestingError("TestClock.runAllTimers() maxIterations must be a positive integer.");
    }
    let count = 0;
    while (count < maxIterations) {
      if (!clockFn.runNextTimer()) return count;
      count++;
    }
    throw new TestingError(
      `TestClock.runAllTimers() exceeded maxIterations (${maxIterations}); check for infinite self-rescheduling timers.`,
    );
  };

  clockFn.runAllTimersAsync = async (maxIterations = 10_000): Promise<number> => {
    if (!isPositiveInteger(maxIterations)) {
      throw new TestingError(
        "TestClock.runAllTimersAsync() maxIterations must be a positive integer.",
      );
    }
    let count = 0;
    while (count < maxIterations) {
      await flushMicrotasks();
      const next = heapPeek();
      if (!next) return count;
      popAndFire(next);
      count++;
    }
    throw new TestingError(
      `TestClock.runAllTimersAsync() exceeded maxIterations (${maxIterations}); check for infinite self-rescheduling timers.`,
    );
  };

  clockFn.pendingTimers = (): number => timers.size;

  clockFn.reset = (nextInitialTime: number | Date = DEFAULT_INITIAL_TIME): void => {
    currentMs = toEpochMs(nextInitialTime);
    monotonicMs = 0;
    timers.clear();
    heap.length = 0;
  };

  return clockFn;
}
