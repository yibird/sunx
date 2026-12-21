import type { CacheSerializer, JsonValue, JsonData } from "../contracts.ts";
import { CacheSerializationError } from "../errors.ts";

function assertPlainJsonValue(item: unknown, seen: Set<object>): void {
  if (
    item === null ||
    typeof item === "string" ||
    typeof item === "boolean" ||
    (typeof item === "number" && Number.isFinite(item))
  ) {
    return;
  }

  if (typeof item !== "object") {
    throw new TypeError(
      "Cache value must be JSON data; provide a custom serializer for other types.",
    );
  }

  if (seen.has(item)) {
    throw new TypeError("Converting circular structure to JSON.");
  }

  if ("toJSON" in item) {
    const toJsonDesc = Object.getOwnPropertyDescriptor(item, "toJSON");
    if (!toJsonDesc || !("value" in toJsonDesc) || typeof toJsonDesc.value === "function") {
      throw new TypeError("Encode objects with toJSON explicitly before caching.");
    }
  }

  if (Array.isArray(item)) {
    seen.add(item);
    for (let i = 0; i < item.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(item, i);
      if (!descriptor || !("value" in descriptor)) {
        throw new TypeError("Cache plain data properties, not accessors or array holes.");
      }
      assertPlainJsonValue(descriptor.value, seen);
    }
    seen.delete(item);
    return;
  }

  const proto = Object.getPrototypeOf(item);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(
      "Cache value must be JSON data; provide a custom serializer for other types.",
    );
  }

  seen.add(item);
  const keys = Object.keys(item);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const descriptor = Object.getOwnPropertyDescriptor(item, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError("Cache plain data properties, not accessors.");
    }
    assertPlainJsonValue(descriptor.value, seen);
  }
  seen.delete(item);
}

/**
 * 默认 JSON 序列化器。
 * - 支持所有标准 JSON 值（`null`、`boolean`、`number`、`string`、普通对象与数组）；
 * - 先在 JS 侧快速校验纯 JSON 与循环引用，再调用原生无 replacer `JSON.stringify` 编码；
 * - 拒绝会被 JSON 隐式丢弃或转换的值；请在写入前显式编码 `Date` / `Map` / `Set` 等富类型。
 * - 如需支持富类型或自定义编码格式，可在 `CacheOptions.serializer` 中替换为自定义同步/异步实现。
 */
export class JsonCacheSerializer implements CacheSerializer<JsonValue> {
  /** 将业务值编码为 JSON 字符串；不可表示为 JSON 的值（如 `undefined`、函数、`Symbol`）会显式报错。 */
  serialize<T>(value: T & JsonData<T>): string {
    try {
      assertPlainJsonValue(value, new Set<object>());
      const json = JSON.stringify(value);
      if (typeof json !== "string") {
        throw new TypeError("Value cannot be represented as JSON.");
      }
      return json;
    } catch (cause) {
      throw new CacheSerializationError("serialize", { cause });
    }
  }

  /** 将 JSON 字符串还原为业务值；非法 JSON 统一包装为 `CacheSerializationError`。 */
  deserialize<T>(value: string): T {
    try {
      return JSON.parse(value) as T;
    } catch (cause) {
      throw new CacheSerializationError("deserialize", { cause });
    }
  }
}
