/** 极简有界字符串键缓存，防止意外高基数输入导致内存无限增长。 */
export interface BoundedCache<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): V;
}

export function createBoundedCache<V>(maxSize = 512): BoundedCache<V> {
  const map = new Map<string, V>();
  return {
    get(key: string): V | undefined {
      return map.get(key);
    },
    set(key: string, value: V): V {
      if (map.size < maxSize) {
        map.set(key, value);
      }
      return value;
    },
  };
}
