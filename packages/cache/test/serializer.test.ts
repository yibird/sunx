import { expect, test } from "bun:test";
import {
  CacheSerializationError,
  createCache,
  JsonCacheSerializer,
  type Cache,
  type CacheOptions,
} from "../index.ts";

test("annotated caches accept DTO interfaces and reject non-JSON values", async () => {
  interface UserDTO {
    id: string;
  }
  const dto: UserDTO = { id: "ada" };
  const options: CacheOptions = {};
  await using cache = await createCache(options);
  const injected: Cache = cache;
  await injected.set("user", dto);
  await cache.scope("users").mset([["one", dto]]);
  expect(await cache.get("user")).toEqual(dto);
  // @ts-expect-error annotating the options must not widen the default serializer
  await expect(cache.set("date", new Date())).rejects.toBeInstanceOf(CacheSerializationError);
  // @ts-expect-error annotating Cache must not allow rich values either
  await expect(injected.set("map", new Map())).rejects.toBeInstanceOf(CacheSerializationError);
  const accessor = {
    get date() {
      return new Date(0);
    },
  };
  // @ts-expect-error a Date returned by an accessor cannot round-trip as JSON data
  await expect(cache.set("getter", accessor)).rejects.toBeInstanceOf(CacheSerializationError);
});

test("JsonCacheSerializer round-trips JSON values", () => {
  const serializer = new JsonCacheSerializer();
  expect(serializer.deserialize(serializer.serialize(null))).toBeNull();
  expect(serializer.deserialize(serializer.serialize({ a: 1, nested: [true, false] }))).toEqual({
    a: 1,
    nested: [true, false],
  });
});

test("default cache rejects lossy writes while custom serializers can accept rich types", async () => {
  await using cache = await createCache();
  // @ts-expect-error Date is not JSON data
  await expect(cache.set("date", new Date())).rejects.toBeInstanceOf(CacheSerializationError);
  // @ts-expect-error a scoped batch uses the same serializer as its root
  await expect(cache.scope("nested").mset([["map", new Map()]])).rejects.toBeInstanceOf(
    CacheSerializationError,
  );
  // @ts-expect-error a cache factory cannot return a nested Set
  await expect(cache.getOrSet("set", () => ({ value: new Set() }))).rejects.toBeInstanceOf(
    CacheSerializationError,
  );
  await using custom = await createCache({
    serializer: {
      serialize: (date: Date) => date.toISOString(),
      deserialize: <T>(raw: string) => new Date(raw) as T,
    },
  });
  const date = new Date(0);
  await custom.set("date", date);
  expect(await custom.get<Date>("date")).toEqual(date);
});

test("JsonCacheSerializer reports unsupported values and malformed JSON", () => {
  const serializer = new JsonCacheSerializer();
  // @ts-expect-error undefined is not a JSON value
  expect(() => serializer.serialize(undefined)).toThrow(CacheSerializationError);
  // @ts-expect-error functions are not JSON values
  expect(() => serializer.serialize(() => 1)).toThrow(CacheSerializationError);
  // @ts-expect-error bigint is not a JSON value
  expect(() => serializer.serialize(1n)).toThrow(CacheSerializationError);
  const circular: { self?: typeof circular } = {};
  circular.self = circular;
  expect(() => serializer.serialize(circular)).toThrow(CacheSerializationError);
  expect(() => serializer.deserialize("{")).toThrow(CacheSerializationError);

  // 共享（非环）DAG 引用允许序列化，accessor / toJSON / 稀疏数组洞 / 非普通原型被拒绝
  const shared = { ok: true };
  expect(serializer.deserialize(serializer.serialize({ a: shared, b: shared }))).toEqual({
    a: { ok: true },
    b: { ok: true },
  });
  const sparse: number[] = [];
  sparse[0] = 1;
  sparse[2] = 3;
  expect(() => serializer.serialize(sparse as never)).toThrow(CacheSerializationError);
  const withToJson = { toJSON: () => 42 };
  expect(() => serializer.serialize(withToJson as never)).toThrow(CacheSerializationError);
  expect(() => serializer.serialize(Number.NaN)).toThrow(CacheSerializationError);
  expect(() => serializer.serialize(Number.POSITIVE_INFINITY)).toThrow(CacheSerializationError);
  const customProto = Object.assign(Object.create({ inherited: 1 }), { a: 1 });
  expect(() => serializer.serialize(customProto)).toThrow(CacheSerializationError);
});
