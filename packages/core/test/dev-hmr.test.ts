import { afterEach, expect, test } from "bun:test";
import {
  disposeDevResources,
  getDevResource,
  isDevHmrEnabled,
  retainDevResource,
  retainDevResourceSync,
} from "../index.ts";

const originalEnv = process.env.NODE_ENV;

afterEach(async () => {
  process.env.NODE_ENV = originalEnv;
  await disposeDevResources();
});

test("retainDevResource preserves instances across reloads and calls close()/dispose()/custom disposer", async () => {
  process.env.NODE_ENV = "development";
  expect(isDevHmrEnabled()).toBe(true);

  let creations = 0;
  const r1 = await retainDevResource("test:db", async () => {
    creations++;
    const item = {
      id: creations,
      closed: false,
      close() {
        item.closed = true;
      },
    };
    return item;
  });
  const r2 = await retainDevResource("test:db", async () => {
    creations++;
    const item = {
      id: creations,
      closed: false,
      close() {
        item.closed = true;
      },
    };
    return item;
  });
  expect(r2).toBe(r1);
  expect(creations).toBe(1);
  expect(getDevResource("test:db")).toBe(r1);

  let disposed = false;
  retainDevResourceSync("test:disp", () => ({
    dispose() {
      disposed = true;
    },
  }));

  await disposeDevResources();
  expect(r1.closed).toBe(true);
  expect(disposed).toBe(true);
  expect(getDevResource("test:db")).toBeUndefined();

  // Custom disposer callback
  const seenKeys: string[] = [];
  retainDevResourceSync("test:custom", () => ({ ok: true }));
  await disposeDevResources((_val, key) => {
    seenKeys.push(key);
  });
  expect(seenKeys).toEqual(["test:custom"]);
});

test("retainDevResource bypasses global cache in production", async () => {
  process.env.NODE_ENV = "production";
  expect(isDevHmrEnabled()).toBe(false);

  let creations = 0;
  const a = await retainDevResource("prod:db", () => ({ id: ++creations }));
  const b = await retainDevResource("prod:db", () => ({ id: ++creations }));
  expect(a).not.toBe(b);
  expect(creations).toBe(2);
  expect(getDevResource("prod:db")).toBeUndefined();
});
