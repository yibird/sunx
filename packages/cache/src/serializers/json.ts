import type { CacheSerializer, JsonValue, JsonData } from "../contracts.ts";
import { CacheSerializationError } from "../errors.ts";

/**
 * 默认 JSON 序列化器。
 * - 支持所有标准 JSON 值（`null`、`boolean`、`number`、`string`、普通对象与数组）；
 * - 拒绝会被 JSON 隐式丢弃或转换的值；请在写入前显式编码 `Date` / `Map` / `Set` 等富类型。
 * - 如需支持富类型或自定义编码格式，可在 `CacheOptions.serializer` 中替换为自定义同步/异步实现。
 */
export class JsonCacheSerializer implements CacheSerializer<JsonValue> {
  /** 将业务值编码为 JSON 字符串；不可表示为 JSON 的值（如 `undefined`、函数、`Symbol`）会显式报错。 */
  serialize<T>(value: T & JsonData<T>): string {
    let json: string | undefined;
    try {
      json = JSON.stringify(value, function (key, item: unknown) {
        // JSON 会先调用 toJSON；检查原始数据属性，避免 Date 等悄悄改变类型。
        const original = Object.getOwnPropertyDescriptor(this, key);
        if (original && !("value" in original)) {
          throw new TypeError("Cache plain data properties, not accessors.");
        }
        if (
          original &&
          "value" in original &&
          original.value !== item &&
          typeof original.value === "object" &&
          original.value !== null
        ) {
          throw new TypeError("Encode objects with toJSON explicitly before caching.");
        }
        if (
          item === null ||
          typeof item === "string" ||
          typeof item === "boolean" ||
          (typeof item === "number" && Number.isFinite(item))
        )
          return item;
        if (
          typeof item === "object" &&
          (Array.isArray(item) ||
            Object.getPrototypeOf(item) === Object.prototype ||
            Object.getPrototypeOf(item) === null)
        )
          return item;
        throw new TypeError(
          "Cache value must be JSON data; provide a custom serializer for other types.",
        );
      });
    } catch (cause) {
      throw new CacheSerializationError("serialize", { cause });
    }
    if (typeof json !== "string") {
      throw new CacheSerializationError("serialize", {
        cause: new TypeError("Value cannot be represented as JSON."),
      });
    }
    return json;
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
