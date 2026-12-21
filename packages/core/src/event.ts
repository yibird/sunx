import { createToken } from "./token.ts";

export type EventMap = Record<string, unknown>;
export type EventHandler<T> = (payload: T) => void | Promise<void>;

/**
 * 进程内事件总线，不提供持久化、重试或跨进程投递。
 * `emit()` 同步按注册顺序调用监听器且不等待异步结果；监听器同步抛错会立即中断发布。
 * `emitAsync()` 同样按注册顺序串行等待，任一监听器拒绝时停止并抛出该错误。
 */
export interface EventBus<Events extends object = EventMap> {
  on<K extends keyof Events & string>(event: K, handler: EventHandler<Events[K]>): () => void;
  once<K extends keyof Events & string>(event: K, handler: EventHandler<Events[K]>): () => void;
  off<K extends keyof Events & string>(event: K, handler: EventHandler<Events[K]>): void;
  emit<K extends keyof Events & string>(event: K, payload: Events[K]): void;
  emitAsync<K extends keyof Events & string>(event: K, payload: Events[K]): Promise<void>;
  /** 移除全部订阅；Application 关闭时会对应用总线调用。 */
  clear(): void;
}

/** 创建进程内事件总线的可选配置。 */
export interface CreateEventBusOptions {
  /** 当 `emit()` 触发的异步监听器返回被拒绝的 Promise/Thenable 时调用，用于安全记录错误避免未捕获拒绝崩溃。 */
  readonly onAsyncError?: (error: unknown, event: string) => void;
}

/** 内部监听条目；`active` 作为墓碑标记，支持在遍历快照期间安全取消或清空监听。 */
type Entry = { handler: (payload: never) => unknown; once: boolean; active: boolean };

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * 每次调用创建独立总线；事件名与负载的类型关联由 `Events` 映射保留。
 *
 * 内部采用写时复制（Copy-on-Write）监听器数组：`emit()` / `emitAsync()` 直接遍历当前不可变快照，
 * 热路径零数组分配；`on()` / `off()` / `once` 移除时替换数组，并通过 `active` 标记即时阻断已取消监听器。
 */
export function createEventBus<Events extends object = EventMap>(
  options?: CreateEventBusOptions,
): EventBus<Events> {
  const listeners = new Map<string, readonly Entry[]>();
  const onAsyncError = options?.onAsyncError;

  const remove = (event: string, entry: Entry): void => {
    const list = listeners.get(event);
    if (!list) return;
    const index = list.indexOf(entry);
    if (index === -1) return;
    if (list.length === 1) {
      listeners.delete(event);
      return;
    }
    const next = list.slice(0, index);
    for (let i = index + 1; i < list.length; i++) next.push(list[i]!);
    listeners.set(event, next);
  };

  /** 批量压缩已失活的 `once` 条目，避免同批多个 `once` 触发时的 O(N^2) 数组拷贝。 */
  const compactInactive = (event: string): void => {
    const current = listeners.get(event);
    if (current === undefined) return;
    let kept: Entry[] | undefined;
    for (let i = 0; i < current.length; i++) {
      const item = current[i]!;
      if (!item.active) {
        if (kept === undefined) kept = current.slice(0, i);
      } else if (kept !== undefined) {
        kept.push(item);
      }
    }
    if (kept === undefined) return;
    if (kept.length) listeners.set(event, kept);
    else listeners.delete(event);
  };

  const subscribe = <K extends keyof Events & string>(
    event: K,
    handler: EventHandler<Events[K]>,
    once: boolean,
  ): (() => void) => {
    const entry: Entry = { handler: handler as Entry["handler"], once, active: true };
    const list = listeners.get(event);
    listeners.set(event, list ? [...list, entry] : [entry]);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      remove(event, entry);
    };
  };

  return {
    on: (event, handler) => subscribe(event, handler, false),
    once: (event, handler) => subscribe(event, handler, true),
    off(event, handler) {
      const list = listeners.get(event);
      if (!list) return;
      const kept: Entry[] = [];
      let changed = false;
      for (let i = 0; i < list.length; i++) {
        const entry = list[i]!;
        if (entry.handler === handler) {
          entry.active = false;
          changed = true;
        } else {
          kept.push(entry);
        }
      }
      if (!changed) return;
      if (kept.length) listeners.set(event, kept);
      else listeners.delete(event);
    },
    emit(event, payload) {
      const list = listeners.get(event);
      if (!list) return;
      let firedOnce = 0;
      try {
        for (let i = 0; i < list.length; i++) {
          const entry = list[i]!;
          if (!entry.active) continue;
          if (entry.once) {
            entry.active = false;
            firedOnce++;
          }
          const fn = entry.handler as (payload: unknown) => unknown;
          const result = fn(payload);
          if (isThenable(result)) {
            result.then(undefined, (error: unknown) => {
              if (!onAsyncError) return;
              try {
                onAsyncError(error, event);
              } catch {
                // 异步错误回调自身抛错不得导致未捕获拒绝。
              }
            });
          }
        }
      } finally {
        if (firedOnce > 0) compactInactive(event);
      }
    },
    async emitAsync(event, payload) {
      const list = listeners.get(event);
      if (!list) return;
      let firedOnce = 0;
      try {
        for (let i = 0; i < list.length; i++) {
          const entry = list[i]!;
          if (!entry.active) continue;
          if (entry.once) {
            entry.active = false;
            firedOnce++;
          }
          const fn = entry.handler as (payload: unknown) => unknown;
          await fn(payload);
        }
      } finally {
        if (firedOnce > 0) compactInactive(event);
      }
    },
    clear() {
      // 先将所有活跃条目标记为失活，确保正在进行的 emit/emitAsync 立即停止后续投递。
      for (const list of listeners.values()) {
        for (let i = 0; i < list.length; i++) list[i]!.active = false;
      }
      listeners.clear();
    },
  };
}

/** 注入应用级事件总线的保留 Token；关闭应用时订阅会被清理。 */
export const EVENT_BUS = createToken<EventBus>("sunx:events");
