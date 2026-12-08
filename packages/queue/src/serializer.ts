import type { QueueSerializer } from "./contracts.ts";
import { QueueSerializationError } from "./errors.ts";

/**
 * 默认 JSON 负载序列化器。
 * 显式拒绝顶层 `undefined`、函数、Symbol、循环引用与 `BigInt` 等无法由 JSON 表达的值，
 * 并统一抛出 `QueueSerializationError`（`SXQ8004`）。
 */
export class JsonQueueSerializer implements QueueSerializer {
  serialize(value: unknown): string {
    if (value === undefined) {
      throw new QueueSerializationError("serialize", "Queue job payload cannot be undefined.");
    }
    let raw: string | undefined;
    try {
      raw = JSON.stringify(value);
    } catch (cause) {
      throw new QueueSerializationError(
        "serialize",
        "Failed to serialize queue job payload to JSON.",
        { cause },
      );
    }
    if (typeof raw !== "string") {
      throw new QueueSerializationError(
        "serialize",
        "Queue job payload cannot be represented as JSON.",
      );
    }
    return raw;
  }

  deserialize<T = unknown>(raw: string): T {
    if (typeof raw !== "string") {
      throw new QueueSerializationError(
        "deserialize",
        "Serialized queue job payload must be a string.",
      );
    }
    try {
      return JSON.parse(raw) as T;
    } catch (cause) {
      throw new QueueSerializationError(
        "deserialize",
        "Failed to deserialize queue job payload from JSON.",
        { cause },
      );
    }
  }
}

/** 共享默认 JSON 序列化器实例。 */
export const jsonQueueSerializer: QueueSerializer = new JsonQueueSerializer();
