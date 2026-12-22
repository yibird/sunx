import { expect, spyOn, test } from "bun:test";
import {
  isPromiseLike,
  isThenableObject,
  raceWithAbort,
  silenceRejection,
} from "../../internal.ts";

test("callable thenables only participate in the general Promise check", () => {
  const callable = Object.assign(() => {}, { then() {} });
  expect(isPromiseLike(callable)).toBe(true);
  expect(isThenableObject(callable)).toBe(false);
  for (const value of [null, undefined, "text", {}, { then: true }, () => {}]) {
    expect(isPromiseLike(value)).toBe(false);
    expect(isThenableObject(value)).toBe(false);
  }
  for (const value of [Promise.resolve(1), { then() {} }]) {
    expect(isPromiseLike(value)).toBe(true);
    expect(isThenableObject(value)).toBe(true);
  }
});

test("a throwing then getter stays synchronous and is read once per check", () => {
  let reads = 0;
  const input = {
    get then() {
      reads++;
      throw new Error("bad getter");
    },
  };
  expect(() => isPromiseLike(input)).toThrow("bad getter");
  expect(() => isThenableObject(input)).toThrow("bad getter");
  expect(reads).toBe(2);
});

test("silenceRejection handles both rejected promises and custom thenables", async () => {
  let called = false;
  silenceRejection(undefined);
  silenceRejection(Promise.reject(new Error("ignored")));
  silenceRejection({
    then(_: unknown, reject: (error: Error) => void) {
      called = true;
      reject(new Error("ignored"));
    },
  });
  await Promise.resolve();
  expect(called).toBe(true);
});

const abortReason = (signal: AbortSignal) => new Error("cancelled " + String(signal.reason));

test("raceWithAbort returns the original promise when no signal is provided", () => {
  const task = Promise.resolve(42);
  expect(raceWithAbort(task, undefined, abortReason)).toBe(task);
});

test("raceWithAbort removes listeners on either settlement path", async () => {
  const { signal } = new AbortController();
  const remove = spyOn(signal, "removeEventListener");
  try {
    expect(await raceWithAbort(Promise.resolve(42), signal, abortReason)).toBe(42);
    expect(remove).toHaveBeenCalledTimes(1);
    const failure = new Error("task failed");
    await expect(raceWithAbort(Promise.reject(failure), signal, abortReason)).rejects.toBe(failure);
    expect(remove).toHaveBeenCalledTimes(2);
  } finally {
    remove.mockRestore();
  }
});

test("cancellation uses the package error and observes late task rejections", async () => {
  for (const alreadyAborted of [true, false]) {
    const controller = new AbortController();
    const task = Promise.withResolvers<void>();
    if (alreadyAborted) controller.abort("by caller");
    const waiting = raceWithAbort(task.promise, controller.signal, abortReason);
    if (!alreadyAborted) controller.abort("by caller");
    await expect(waiting).rejects.toThrow("cancelled by caller");
    task.reject(new Error("late failure"));
    await Promise.resolve();
  }
});
