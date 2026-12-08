import { expect, test } from "bun:test";
import { createApp, createEventBus, EVENT_BUS, type EventBus } from "../index.ts";

interface Events {
  "user.created": { userId: string };
  tick: number;
}

test("listeners run in registration order; once fires only once; unsubscribe stops delivery", () => {
  const bus = createEventBus<Events>();
  const seen: string[] = [];
  bus.on("tick", (n) => {
    seen.push(`first:${n}`);
  });
  const unsubscribe = bus.on("tick", (n) => {
    seen.push(`second:${n}`);
  });
  bus.once("tick", (n) => {
    seen.push(`once:${n}`);
  });

  bus.emit("tick", 1);
  bus.emit("tick", 2);
  unsubscribe();
  bus.emit("tick", 3);

  expect(seen).toEqual(["first:1", "second:1", "once:1", "first:2", "second:2", "first:3"]);
});

test("off removes handlers and unsubscribe is idempotent", () => {
  const bus = createEventBus<Events>();
  const seen: number[] = [];
  const handler = (n: number) => {
    seen.push(n);
  };
  bus.on("tick", handler);
  const remove = bus.once("tick", handler);
  bus.off("tick", handler);
  bus.emit("tick", 1);
  remove();
  remove();
  expect(seen).toEqual([]);
});

test("emit does not await async listeners, while emitAsync awaits them sequentially", async () => {
  const bus = createEventBus<Events>();
  const steps: string[] = [];
  bus.on("tick", async (n) => {
    await Promise.resolve();
    steps.push(`slow:${n}`);
  });
  bus.on("tick", (n) => {
    steps.push(`fast:${n}`);
  });
  bus.emit("tick", 1);
  steps.push("after-emit");
  await bus.emitAsync("tick", 2);
  steps.push("after-async");
  expect(steps).toEqual(["fast:1", "after-emit", "slow:1", "slow:2", "fast:2", "after-async"]);
});

test("emitAsync skips listeners removed by an earlier listener and fires once handlers only once", async () => {
  const bus = createEventBus<Events>();
  const seen: string[] = [];
  const later = (n: number) => {
    seen.push(`later:${n}`);
  };
  bus.on("tick", () => {
    bus.off("tick", later);
  });
  bus.on("tick", later);
  bus.once("tick", (n) => {
    seen.push(`once:${n}`);
  });
  await bus.emitAsync("tick", 1);
  await bus.emitAsync("tick", 2);
  expect(seen).toEqual(["once:1"]);
});

test("clear removes every listener", async () => {
  const bus = createEventBus<Events>();
  let calls = 0;
  bus.on("tick", () => {
    calls++;
  });
  bus.once("tick", () => {
    calls++;
  });
  bus.clear();
  bus.emit("tick", 1);
  await bus.emitAsync("tick", 2);
  expect(calls).toBe(0);
});

test("the application bus is injectable and cleared on close", async () => {
  const app = createApp({
    name: "Root",
    providers: [{ provide: "bus", inject: [EVENT_BUS], useFactory: (bus: EventBus) => bus }],
  });
  await app.init();
  expect(await app.resolve("bus")).toBe(app.events);
  let calls = 0;
  app.events.on("tick", () => {
    calls++;
  });
  app.events.emit("tick", 1);
  expect(calls).toBe(1);
  await app.close();
  app.events.emit("tick", 2);
  expect(calls).toBe(1);
});

test("synchronous listener errors stop emit; async rejection stops emitAsync", async () => {
  const bus = createEventBus<Events>();
  const seen: number[] = [];
  bus.on("tick", () => {
    throw new Error("sync failed");
  });
  bus.on("tick", (n) => {
    seen.push(n);
  });
  expect(() => bus.emit("tick", 1)).toThrow("sync failed");
  expect(seen).toEqual([]);

  const asyncBus = createEventBus<Events>();
  const asyncSeen: number[] = [];
  asyncBus.on("tick", async () => {
    throw new Error("async failed");
  });
  asyncBus.on("tick", (n) => {
    asyncSeen.push(n);
  });
  await expect(asyncBus.emitAsync("tick", 2)).rejects.toThrow("async failed");
  expect(asyncSeen).toEqual([]);
});
