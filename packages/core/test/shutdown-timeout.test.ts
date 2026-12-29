import { expect, test } from "bun:test";
import {
  APPLICATION_LIFECYCLE,
  createApp,
  createToken,
  type Application,
  type ApplicationLifecycle,
} from "../index.ts";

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

test("H02: hanging external logger.flush() is bounded by closeTimeout without closing logger or masking original error", async () => {
  let closedExternal = false;
  const hangingLogger = {
    level: "info" as const,
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return this;
    },
    flush() {
      return new Promise<void>(() => {});
    },
    close() {
      closedExternal = true;
    },
  };

  // 1. Normal close with hanging logger.flush() completes within closeTimeout and does not close external logger
  const app1 = createApp({}, { logger: hangingLogger, closeTimeout: 30 });
  await app1.init();
  const t0 = performance.now();
  await app1.close();
  expect(performance.now() - t0).toBeLessThan(500);
  expect(app1.state).toBe("stopped");
  expect(closedExternal).toBe(false);

  // 2. Original dispose error is NOT overwritten when logger.flush() hangs past closeTimeout
  const app2 = createApp(
    {
      providers: [
        {
          provide: "bad",
          useFactory: () => ({
            dispose() {
              throw new Error("original-dispose-failure");
            },
          }),
        },
      ],
    },
    { logger: hangingLogger, closeTimeout: 30 },
  );
  await app2.init();
  const t1 = performance.now();
  await expect(app2.close()).rejects.toBeInstanceOf(AggregateError);
  expect(performance.now() - t1).toBeLessThan(500);
  expect(closedExternal).toBe(false);

  // 3. Original ShutdownTimeoutError from shutdown hook is NOT overwritten and does not wait again on flush()
  const app3 = createApp(
    {
      providers: [
        {
          provide: "hang",
          useFactory: () => ({
            onApplicationShutdown: () => new Promise<void>(() => {}),
          }),
        },
      ],
    },
    { logger: hangingLogger, closeTimeout: 30 },
  );
  await app3.init();
  const t2 = performance.now();
  await expect(app3.close()).rejects.toMatchObject({
    name: "ShutdownTimeoutError",
    phase: "running shutdown hooks",
  });
  expect(performance.now() - t2).toBeLessThan(500);
  expect(closedExternal).toBe(false);

  // 4. A shutdown hook that erroneously awaits app.close() (self-wait deadlock) is bounded by closeTimeout,
  //    and subsequent stop() after timeout still rejects with ApplicationStateError.
  const app4 = createApp(
    {
      providers: [
        {
          provide: "self-wait",
          useFactory: () => ({
            onApplicationShutdown(): Promise<void> {
              return app4.close();
            },
          }),
        },
      ],
    },
    { closeTimeout: 30 },
  );
  await app4.init();
  await app4.start();
  const t3 = performance.now();
  await expect(app4.close()).rejects.toMatchObject({
    name: "ShutdownTimeoutError",
    phase: "running shutdown hooks",
  });
  expect(performance.now() - t3).toBeLessThan(500);
  expect(app4.state).toBe("failed");
  await expect(app4.stop()).rejects.toThrow(/Cannot stop application in state "failed"/);

  // 5. close() first -> abort listener calls stop(), hanging shutdown hook + closeTimeout=30:
  //    BOTH close() and stop() reject promptly with ShutdownTimeoutError; late resolve/reject does not alter outcome.
  for (const lateMode of ["resolve", "reject"] as const) {
    const hangGate = Promise.withResolvers<void>();
    let reentrantStop: Promise<void> | undefined;
    const app5: Application = createApp(
      {
        providers: [
          {
            provide: "hang-close-stop",
            inject: [APPLICATION_LIFECYCLE],
            useFactory: (lifecycle: ApplicationLifecycle) => {
              lifecycle.signal.addEventListener("abort", () => {
                reentrantStop = app5.stop();
              });
              return {
                onApplicationShutdown: () => hangGate.promise,
              };
            },
          },
        ],
      },
      { closeTimeout: 30 },
    );
    await app5.init();
    await app5.start();

    const started = performance.now();
    const closeP = app5.close();
    expect(reentrantStop).toBeDefined();
    const [closeRes, stopRes] = await Promise.allSettled([closeP, reentrantStop!]);
    expect(performance.now() - started).toBeLessThan(500);
    expect(closeRes.status).toBe("rejected");
    expect(stopRes.status).toBe("rejected");
    expect((closeRes as PromiseRejectedResult).reason).toMatchObject({
      name: "ShutdownTimeoutError",
      phase: "running shutdown hooks",
    });
    expect((stopRes as PromiseRejectedResult).reason).toMatchObject({
      name: "ShutdownTimeoutError",
      phase: "running shutdown hooks",
    });

    // Late settlement of the hanging hook must not trigger unhandled rejections or alter results.
    if (lateMode === "resolve") hangGate.resolve();
    else hangGate.reject(new Error("late-shutdown-boom"));
    await Bun.sleep(10);
  }

  // 6. close() first -> abort listener calls stop(), shutdown succeeds quickly,
  //    then destroy hangs past closeTimeout=30: stop() resolves cleanly while close() times out!
  {
    const destroyHang = new Promise<void>(() => {});
    let reentrantStop: Promise<void> | undefined;
    const app6: Application = createApp(
      {
        providers: [
          {
            provide: "fast-shutdown-slow-destroy",
            inject: [APPLICATION_LIFECYCLE],
            useFactory: (lifecycle: ApplicationLifecycle) => {
              lifecycle.signal.addEventListener("abort", () => {
                reentrantStop = app6.stop();
              });
              return {
                onApplicationShutdown() {},
                onModuleDestroy: () => destroyHang,
              };
            },
          },
        ],
      },
      { closeTimeout: 30 },
    );
    await app6.init();
    await app6.start();
    const closeP = app6.close();
    expect(reentrantStop).toBeDefined();
    await expect(reentrantStop!).resolves.toBeUndefined();
    await expect(closeP).rejects.toMatchObject({
      name: "ShutdownTimeoutError",
      phase: "destroying providers",
    });
  }
});
