import { expect, test } from "bun:test";
import {
  calculateBackoffDelay,
  JsonQueueSerializer,
  QueueConfigurationError,
  QueueSerializationError,
  SystemQueueClock,
} from "../index.ts";

test("calculateBackoffDelay computes fixed backoff accurately", () => {
  expect(calculateBackoffDelay(1, { type: "fixed", delayMs: 250 })).toBe(250);
  expect(calculateBackoffDelay(5, { type: "fixed", delayMs: 250 })).toBe(250);
  expect(calculateBackoffDelay(1, { type: "fixed", delayMs: 500, maxDelayMs: 200 })).toBe(200);
  expect(calculateBackoffDelay(0, { type: "fixed", delayMs: 0 })).toBe(0);
});

test("calculateBackoffDelay computes exponential backoff with maxDelayMs cap and overflow safety", () => {
  const backoff = { type: "exponential" as const, delayMs: 100, maxDelayMs: 1_000 };
  expect(calculateBackoffDelay(1, backoff)).toBe(100);
  expect(calculateBackoffDelay(2, backoff)).toBe(200);
  expect(calculateBackoffDelay(3, backoff)).toBe(400);
  expect(calculateBackoffDelay(4, backoff)).toBe(800);
  expect(calculateBackoffDelay(5, backoff)).toBe(1_000);
  expect(calculateBackoffDelay(100, { type: "exponential", delayMs: 1_000 })).toBe(2_147_483_647);
});

test("calculateBackoffDelay supports deterministic jitter in [0, 0.25] ratio", () => {
  expect(
    calculateBackoffDelay(2, { type: "exponential", delayMs: 100, jitter: true }, () => 0),
  ).toBe(200);
  expect(
    calculateBackoffDelay(2, { type: "exponential", delayMs: 100, jitter: true }, () => 0.5),
  ).toBe(225);
  expect(
    calculateBackoffDelay(2, { type: "exponential", delayMs: 100, jitter: true }, () => 1),
  ).toBe(250);
  expect(
    calculateBackoffDelay(1, { type: "fixed", delayMs: 100, jitter: true }, () => Number.NaN),
  ).toBe(100);
});

test("calculateBackoffDelay rejects malformed backoff options", () => {
  expect(() => calculateBackoffDelay(1, null as never)).toThrow(QueueConfigurationError);
  expect(() => calculateBackoffDelay(1, { type: "linear" as never, delayMs: 10 })).toThrow(
    QueueConfigurationError,
  );
  expect(() => calculateBackoffDelay(1, { type: "fixed", delayMs: -1 })).toThrow(
    QueueConfigurationError,
  );
  expect(() => calculateBackoffDelay(1, { type: "fixed", delayMs: 10.5 })).toThrow(
    QueueConfigurationError,
  );
  expect(() => calculateBackoffDelay(1, { type: "fixed", delayMs: 10, maxDelayMs: -5 })).toThrow(
    QueueConfigurationError,
  );
  expect(() =>
    calculateBackoffDelay(1, { type: "fixed", delayMs: 10, jitter: "yes" as never }),
  ).toThrow(QueueConfigurationError);
});

test("JsonQueueSerializer round-trips JSON primitives, arrays and objects", () => {
  const serializer = new JsonQueueSerializer();
  for (const sample of [null, false, 0, "", { a: 1, nested: ["x", true] }, [1, 2, 3]]) {
    const raw = serializer.serialize(sample);
    expect(serializer.deserialize(raw)).toEqual(sample);
  }
});

test("JsonQueueSerializer rejects undefined, unserializable payloads and malformed JSON", () => {
  const serializer = new JsonQueueSerializer();

  expect(() => serializer.serialize(undefined)).toThrow(QueueSerializationError);
  expect(() => serializer.serialize(() => {})).toThrow(QueueSerializationError);
  expect(() => serializer.serialize(Symbol("x"))).toThrow(QueueSerializationError);
  expect(() => serializer.serialize(10n)).toThrow(QueueSerializationError);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(() => serializer.serialize(circular)).toThrow(QueueSerializationError);

  expect(() => serializer.deserialize("{invalid-json")).toThrow(QueueSerializationError);
  expect(() => serializer.deserialize(123 as never)).toThrow(QueueSerializationError);
});

test("SystemQueueClock provides timestamps and unref'd cancellable timers", () => {
  const clock = new SystemQueueClock();
  expect(clock.now()).toBeGreaterThan(0);
  expect(clock.monotonicNow()).toBeGreaterThanOrEqual(0);
  let fired = false;
  const handle = clock.setTimeout(() => {
    fired = true;
  }, 5_000);
  clock.clearTimeout(handle);
  expect(fired).toBe(false);
});
