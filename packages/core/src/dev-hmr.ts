// @sunxjs/transform-ignore

const DEV_RESOURCES_KEY = Symbol.for("sunx:dev:resources");

type ResourceStore = Map<string, unknown>;

interface GlobalWithDevResources {
  [DEV_RESOURCES_KEY]?: ResourceStore;
}

/** Returns true when lossless HMR resource retention is active (non-production). */
export function isDevHmrEnabled(): boolean {
  return process.env.NODE_ENV !== "production";
}

function getStore(): ResourceStore {
  const host = globalThis as unknown as GlobalWithDevResources;
  return (host[DEV_RESOURCES_KEY] ??= new Map<string, unknown>());
}

/**
 * Retains an async resource (e.g. DB pool, Redis client) across Bun `--hot` module reloads.
 * In production (`NODE_ENV === "production"`), invokes `create()` directly with zero global state.
 */
export function retainDevResource<T>(key: string, create: () => Promise<T>): Promise<T>;
export function retainDevResource<T>(key: string, create: () => T): Promise<Awaited<T>>;
export async function retainDevResource<T>(
  key: string,
  create: () => T | Promise<T>,
): Promise<Awaited<T>> {
  if (!isDevHmrEnabled()) {
    return (await create()) as Awaited<T>;
  }
  const store = getStore();
  if (store.has(key)) {
    return store.get(key) as Awaited<T>;
  }
  const created = (await create()) as Awaited<T>;
  store.set(key, created);
  return created;
}

/** Synchronous variant of `retainDevResource()`. */
export function retainDevResourceSync<T>(key: string, create: () => T): T {
  if (!isDevHmrEnabled()) {
    return create();
  }
  const store = getStore();
  if (store.has(key)) {
    return store.get(key) as T;
  }
  const created = create();
  store.set(key, created);
  return created;
}

/** Looks up a previously retained dev resource without creating it. */
export function getDevResource<T>(key: string): T | undefined {
  if (!isDevHmrEnabled()) return undefined;
  return (globalThis as unknown as GlobalWithDevResources)[DEV_RESOURCES_KEY]?.get(key) as
    T | undefined;
}

/** Disposes and removes all retained dev resources (useful for clean shutdown & tests). */
export async function disposeDevResources(
  disposer?: (value: unknown, key: string) => void | Promise<void>,
): Promise<void> {
  const host = globalThis as unknown as GlobalWithDevResources;
  const store = host[DEV_RESOURCES_KEY];
  if (!store) return;
  const entries = [...store.entries()];
  store.clear();
  for (const [key, value] of entries) {
    if (disposer) {
      await disposer(value, key);
    } else if (value && typeof value === "object") {
      const obj = value as { close?: () => unknown; dispose?: () => unknown };
      if (typeof obj.close === "function") await obj.close();
      else if (typeof obj.dispose === "function") await obj.dispose();
    }
  }
}
