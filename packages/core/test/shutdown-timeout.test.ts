import { expect, test } from "bun:test";
import { createApp, createToken } from "../index.ts";

test("close timeout reports the unfinished phase and leaves the app failed", async () => {
  const app = createApp(
    {
      providers: [
        {
          provide: "hang",
          useFactory: () => ({ onApplicationShutdown: () => new Promise<void>(() => {}) }),
        },
      ],
    },
    { closeTimeout: 25 },
  );
  await app.init();
  let emitted = 0;
  app.events.on("tick", () => {
    emitted++;
  });
  const started = performance.now();
  await expect(app.close()).rejects.toMatchObject({
    name: "ShutdownTimeoutError",
    phase: "running shutdown hooks",
  });
  expect(performance.now() - started).toBeLessThan(1000);
  expect(app.state).toBe("failed");
  app.events.emit("tick", 1);
  expect(emitted).toBe(0);
});

test("a hanging scope disposal is reported as a timeout and stops later phases", async () => {
  const SCOPED = createToken<object>("scoped");
  const app = createApp(
    {
      providers: [
        {
          provide: SCOPED,
          scope: "scoped",
          useFactory: () => ({ dispose: () => new Promise<void>(() => {}) }),
        },
      ],
    },
    { closeTimeout: 25 },
  );
  await app.init();
  const scope = app.createScope();
  await scope.resolve(SCOPED);
  await expect(app.close()).rejects.toMatchObject({
    name: "ShutdownTimeoutError",
    phase: "disposing scopes",
  });
  expect(app.state).toBe("failed");
});

test("a hanging provider disposal is reported as a timeout", async () => {
  const app = createApp(
    {
      providers: [
        {
          provide: "hang",
          useFactory: () => ({ dispose: () => new Promise<void>(() => {}) }),
        },
      ],
    },
    { closeTimeout: 25 },
  );
  await app.init();
  await expect(app.close()).rejects.toMatchObject({
    name: "ShutdownTimeoutError",
    phase: "destroying providers",
  });
  expect(app.state).toBe("failed");
});

test("a close within the configured timeout completes normally", async () => {
  let disposed = 0;
  const app = createApp(
    {
      providers: [
        {
          provide: "resource",
          useFactory: () => ({
            dispose: () => {
              disposed++;
            },
          }),
        },
      ],
    },
    { closeTimeout: 1000 },
  );
  await app.init();
  await app.close();
  expect(app.state).toBe("stopped");
  expect(disposed).toBe(1);
});

test("invalid closeTimeout values are rejected when creating the application", () => {
  for (const closeTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => createApp({}, { closeTimeout })).toThrow(RangeError);
  }
});
