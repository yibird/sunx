import type { CacheSerializer } from "../contracts.ts";
import { CacheSerializationError } from "../errors.ts";

/**
 * 默认 JSON 序列化器。
 * - 支持所有标准 JSON 值（`null`、`boolean`、`number`、`string`、普通对象与数组）；
 * - `Date` 会序列化为 ISO 字符串，`Map`/`Set`/`BigInt`/函数/循环引用遵循 `JSON.stringify` 限制并抛出 `CacheSerializationError`；
 * - 如需支持富类型或自定义编码格式，可在 `CacheOptions.serializer` 中替换为自定义同步/异步实现。
 */
export class JsonCacheSerializer implements CacheSerializer {
  /** 将业务值编码为 JSON 字符串；不可表示为 JSON 的值（如 `undefined`、函数、`Symbol`）会显式报错。 */
  serialize(value: unknown): string {
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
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
