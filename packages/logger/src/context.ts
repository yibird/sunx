import { AsyncLocalStorage } from "node:async_hooks";
import type { LogContext } from "@sunxjs/core";
import { setProp } from "./internal.ts";

/**
 * 进程内异步日志上下文存储。
 * 每个 `runWithLogContext` 作用域持有独立浅拷贝可变字典，
 * 使 `updateLogContext` 可在当前请求内原地补充字段（如 `userId`）且绝不污染外层作用域。
 */
const logContextStorage = new AsyncLocalStorage<Record<string, unknown>>();

/**
 * 惰性激活标记：进程内从未调用 `runWithLogContext` / `runWithOwnedLogContext` 前
 * 直接短路 `getLogContext()`，消除未启用异步上下文时的 `AsyncLocalStorage.getStore()` 开销。
 */
let logContextActivated = false;

/**
 * 在新的异步日志上下文中执行回调。
 * 若外层已存在活跃上下文，子作用域自动继承外层字段并由 `fields` 覆盖同名键，且互不污染。
 */
export function runWithLogContext<T>(fields: LogContext, fn: () => T): T {
  const parent = logContextActivated ? logContextStorage.getStore() : undefined;
  logContextActivated = true;
  const nextStore: Record<string, unknown> = parent ? { ...parent, ...fields } : { ...fields };
  return logContextStorage.run(nextStore, fn);
}

/**
 * @internal 调用方已持有本次作用域独占的新建字典：无外层上下文时直接复用，省去一次对象浅拷贝。
 */
export function runWithOwnedLogContext<T>(ownedFields: Record<string, unknown>, fn: () => T): T {
  const parent = logContextActivated ? logContextStorage.getStore() : undefined;
  logContextActivated = true;
  const nextStore = parent ? { ...parent, ...ownedFields } : ownedFields;
  return logContextStorage.run(nextStore, fn);
}

/** 读取当前异步链路上的活跃日志上下文；处于作用域外时返回 `undefined`。 */
export function getLogContext(): LogContext | undefined {
  if (!logContextActivated) return undefined;
  return logContextStorage.getStore();
}

/**
 * 向当前活跃日志上下文追加或更新字段（例如鉴权中间件验签后写入 `{ userId, tenantId }`）。
 * 处于作用域外调用时安全返回 `false` 且不抛错。
 */
export function updateLogContext(fields: LogContext): boolean {
  if (!logContextActivated) return false;
  const store = logContextStorage.getStore();
  if (!store) return false;
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (value === undefined) {
      delete store[key];
    } else {
      setProp(store, key, value);
    }
  }
  return true;
}
