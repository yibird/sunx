import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthSession } from "./contracts.ts";
import type { AuthDefinition, SessionOf } from "./define-auth.ts";
import { AuthUnauthenticatedError } from "./errors.ts";

/**
 * 基于 `AsyncLocalStorage` 的只读请求级认证上下文，按 `realm` 隔离存储。
 * 绝不使用全局可变单例，确保并发请求与多账号体系之间完全隔离。
 */
const authContextStorage = new AsyncLocalStorage<ReadonlyMap<string, AuthSession<any>>>();

function singleEntryMap<K, V>(key: K, value: V): ReadonlyMap<K, V> {
  return {
    size: 1,
    get: (k) => (k === key ? value : undefined),
    has: (k) => k === key,
    forEach(cb, thisArg) {
      cb.call(thisArg, value, key, this);
    },
    entries(): MapIterator<[K, V]> {
      return [[key, value] as [K, V]].values() as MapIterator<[K, V]>;
    },
    keys(): MapIterator<K> {
      return [key].values() as MapIterator<K>;
    },
    values(): MapIterator<V> {
      return [value].values() as MapIterator<V>;
    },
    [Symbol.iterator](): MapIterator<[K, V]> {
      return [[key, value] as [K, V]].values() as MapIterator<[K, V]>;
    },
  };
}

/** 在当前异步调用链内绑定已认证会话（保留外层其他 realm 的上下文，绝不污染外层作用域）。 */
export function runWithAuthContext<T>(session: AuthSession<any>, fn: () => T): T {
  const parent = authContextStorage.getStore();
  const next: ReadonlyMap<string, AuthSession<any>> = parent === undefined
    ? singleEntryMap(session.realm, session)
    : new Map<string, AuthSession<any>>(parent).set(session.realm, session);
  return authContextStorage.run(next, fn);
}

/** 读取当前异步调用链中指定账号体系（或默认单体系）的活跃会话；未认证或处于作用域外返回 `undefined`。 */
export function getCurrentSession(): AuthSession | undefined;
export function getCurrentSession<TDef extends AuthDefinition<any>>(
  auth: TDef,
): SessionOf<TDef> | undefined;
export function getCurrentSession(realm: string): AuthSession | undefined;
export function getCurrentSession(
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> | undefined {
  const store = authContextStorage.getStore();
  if (!store || store.size === 0) return undefined;
  if (authOrRealm !== undefined) {
    const realm = typeof authOrRealm === "string" ? authOrRealm : authOrRealm.realm;
    return store.get(realm);
  }
  const defaultSession = store.get("default");
  if (defaultSession !== undefined) return defaultSession;
  if (store.size === 1) {
    return store.values().next().value;
  }
  return undefined;
}

/** 读取当前活跃会话；若缺失则抛出 `AuthUnauthenticatedError("not_logged_in")`（`SXA13002`）。 */
export function requireCurrentSession(): AuthSession;
export function requireCurrentSession<TDef extends AuthDefinition<any>>(
  auth: TDef,
): SessionOf<TDef>;
export function requireCurrentSession(realm: string): AuthSession;
export function requireCurrentSession(
  authOrRealm?: AuthDefinition<any> | string,
): AuthSession<any> {
  const session =
    authOrRealm === undefined
      ? getCurrentSession()
      : typeof authOrRealm === "string"
        ? getCurrentSession(authOrRealm)
        : getCurrentSession(authOrRealm);
  if (session !== undefined) return session;
  const realm =
    authOrRealm === undefined
      ? "default"
      : typeof authOrRealm === "string"
        ? authOrRealm
        : authOrRealm.realm;
  throw new AuthUnauthenticatedError("not_logged_in", { realm });
}
