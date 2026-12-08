import { expect, test } from "bun:test";
import { CacheSerializationError, JsonCacheSerializer } from "../index.ts";

test("JsonCacheSerializer round-trips JSON values", () => {
  const serializer = new JsonCacheSerializer();
  expect(serializer.deserialize(serializer.serialize(null))).toBeNull();
  expect(serializer.deserialize(serializer.serialize({ a: 1, nested: [true, false] }))).toEqual({
    a: 1,
    nested: [true, false],
  });
});

test("JsonCacheSerializer reports unsupported values and malformed JSON", () => {
  const serializer = new JsonCacheSerializer();
  expect(() => serializer.serialize(undefined)).toThrow(CacheSerializationError);
  expect(() => serializer.serialize(() => 1)).toThrow(CacheSerializationError);
  expect(() => serializer.serialize(1n)).toThrow(CacheSerializationError);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(() => serializer.serialize(circular)).toThrow(CacheSerializationError);
  expect(() => serializer.deserialize("{")).toThrow(CacheSerializationError);
});
