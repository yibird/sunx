import { expect, test } from "bun:test";
import {
  APPLICATION_LIFECYCLE,
  type ApplicationLifecycle,
  ApplicationStateError,
  createApp,
  createToken,
  LifecycleError,
  ProviderCreationError,
} from "../index.ts";

const key = Symbol.for("sunx:deps");
function metadata(type: Function, tokens: readonly unknown[] = []) {
  Object.defineProperty(type, key, {
    value: () => ({
      version: 1,
      dependencies: tokens.map((token, index) => ({ kind: "token", index, token })),
    }),
  });
}

test("creates, initializes, bootstraps, shuts down and destroys in dependency order", async () => {
  const events: string[] = [];
  class Repository {
    async onModuleInit() {
      await Promise.resolve();
      events.push("init:repo");
    }
    onApplicationBootstrap() {
      events.push("bootstrap:repo");
    }
    async onApplicationReady() {
      await Promise.resolve();
      events.push("ready:repo");
    }
    onApplicationShutdown() {
      events.push("shutdown:repo");
    }
    onModuleDestroy() {
      events.push("destroy:repo");
    }
    dispose() {
      events.push("dispose:repo");
    }
  }
  class Service {
    constructor(readonly repository: Repository) {}
    async onModuleInit() {
      events.push("init:service");
    }
    onApplicationBootstrap() {
      events.push("bootstrap:service");
    }
    onApplicationReady() {
      events.push("ready:service");
    }
    onApplicationShutdown() {
      events.push("shutdown:service");
    }
    onModuleDestroy() {
      events.push("destroy:service");
    }
    dispose() {
      events.push("dispose:service");
    }
  }
  metadata(Repository);
  metadata(Service, [Repository]);
  const app = createApp({ providers: [Repository, Service] });
  await app.init();
  expect(events).toEqual(["init:repo", "init:service"]);
  await app.start();
  expect(app.state).toBe("running");
  await app.stop();
  expect(events).toEqual([
    "init:repo",
    "init:service",
    "bootstrap:repo",
    "bootstrap:service",
    "ready:repo",
    "ready:service",
    "shutdown:service",
    "shutdown:repo",
  ]);
  await app.close();
  expect(events.slice(8)).toEqual([
    "destroy:service",
    "destroy:repo",
    "dispose:service",
    "dispose:repo",
  ]);
});

test("close is idempotent and runs each destroy hook at most once", async () => {
  let destroys = 0,
    disposes = 0;
  class Resource {
    onModuleDestroy() {
      destroys++;
    }
    dispose() {
      disposes++;
    }
  }
  metadata(Resource);
  const app = createApp({ providers: [Resource] });
  await app.init();
  await Promise.all([app.close(), app.close()]);
  await app.close();
  expect(destroys).toBe(1);
  expect(disposes).toBe(1);
  expect(app.state).toBe("stopped");
});

test("a failing destroy hook does not prevent other resources from being released", async () => {
  const disposed: string[] = [];
  const app = createApp({
    providers: [
      {
        provide: "first",
        useFactory: () => ({
          onModuleDestroy() {
            throw new Error("destroy failed");
          },
          dispose() {
            disposed.push("first");
          },
        }),
      },
      {
        provide: "second",
        useFactory: () => ({
          onModuleDestroy() {
            disposed.push("second:destroy");
          },
          dispose() {
            disposed.push("second");
          },
        }),
      },
    ],
  });
  await app.init();
  const closing = app.close();
  await expect(closing).rejects.toBeInstanceOf(AggregateError);
  expect(disposed).toEqual(["second:destroy", "second", "first"]);
  expect(app.state).toBe("stopped");
});

test("dispose failures are aggregated without blocking other releases", async () => {
  const disposed: string[] = [];
  const app = createApp({
    providers: [
      {
        provide: "bad",
        useFactory: () => ({
          dispose() {
            disposed.push("bad");
            throw new Error("dispose failed");
          },
        }),
      },
      {
        provide: "good",
        useFactory: () => ({
          dispose() {
            disposed.push("good");
          },
        }),
      },
    ],
  });
  await app.init();
  await expect(app.close()).rejects.toBeInstanceOf(AggregateError);
  expect(disposed).toEqual(["good", "bad"]);
  expect(app.state).toBe("stopped");
});

test("init failure rolls back instances created earlier", async () => {
  let disposed = 0;
  const EARLY = createToken<object>("early");
  const app = createApp({
    providers: [
      {
        provide: EARLY,
        useFactory: () => ({
          dispose: () => {
            disposed++;
          },
        }),
      },
      {
        provide: "boom",
        useFactory: () => {
          throw new Error("nope");
        },
      },
    ],
  });
  try {
    await expect(app.init()).rejects.toBeInstanceOf(ProviderCreationError);
    expect(app.state).toBe("failed");
    expect(disposed).toBe(1);
  } finally {
    await app.close();
  }
  expect(app.state).toBe("stopped");
});

test("ready notifications are app-local, cancellable and run together after all bootstrap hooks", async () => {
  const gate = Promise.withResolvers<void>();
  const feature = {
    providers: [
      {
        provide: "observer",
        inject: [APPLICATION_LIFECYCLE],
        useFactory(lifecycle: ApplicationLifecycle) {
          const log: string[] = [];
          return {
            log,
            onModuleInit() {
              lifecycle.onReady(() => {
                log.push("first");
                queueMicrotask(() => log.push("microtask"));
              });
              const cancel = lifecycle.onReady(() => log.push("cancelled"));
              cancel();
              cancel();
              lifecycle.onReady(() => log.push("second"));
            },
          };
        },
      },
    ],
    exports: ["observer"],
  };
  const root = {
    imports: [feature],
    providers: [
      {
        provide: "last",
        useFactory: () => ({
          onApplicationBootstrap: () => gate.promise,
        }),
      },
    ],
  };
  const a = createApp(root),
    b = createApp(root);
  try {
    await Promise.all([a.init(), b.init()]);
    const logA = a.get<{ log: string[] }>("observer").log,
      logB = b.get<{ log: string[] }>("observer").log;
    const signalA = a.get(APPLICATION_LIFECYCLE).signal,
      signalB = b.get(APPLICATION_LIFECYCLE).signal;
    expect(signalA).not.toBe(signalB);
    a.get(APPLICATION_LIFECYCLE).onReady(() => {
      expect(a.state).toBe("running");
      expect(a.get<{ log: string[] }>("observer").log).toBe(logA);
    });
    const starting = a.start();
    expect(logA).toEqual([]);
    gate.resolve();
    await starting;
    expect(logA).toEqual(["first", "second", "microtask"]);
    expect(logB).toEqual([]);
    const closing = b.close(); // initialized, but never ready
    expect(signalB.aborted).toBe(true);
    expect(signalA.aborted).toBe(false);
    await closing;
    expect(logB).toEqual([]);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

for (const phase of ["init", "bootstrap", "ready"] as const) {
  test(`a ${phase} failure aborts synchronously before rollback`, async () => {
    const log: string[] = [];
    const failure = new Error("failed");
    const app = createApp({
      providers: [
        {
          provide: "observer",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lifecycle: ApplicationLifecycle) {
            lifecycle.signal.addEventListener("abort", () => log.push("abort"), { once: true });
            lifecycle.onReady(() => {
              log.push("ready");
              queueMicrotask(() => log.push(`aborted:${lifecycle.signal.aborted}`));
            });
            lifecycle.onReady(() => {
              if (phase === "ready") throw failure;
            });
            lifecycle.onReady(() => log.push("unexpected"));
            return {
              onModuleInit() {
                if (phase === "init") throw failure;
              },
              onApplicationBootstrap() {
                if (phase === "bootstrap") throw failure;
              },
              onModuleDestroy() {
                log.push("destroy");
              },
            };
          },
        },
      ],
    });
    if (phase !== "init") await app.init();
    const starting = phase === "init" ? app.init() : app.start();
    await expect(starting).rejects.toMatchObject({ cause: failure });
    expect(app.state).toBe("failed");
    expect(log).toEqual(
      phase === "ready" ? ["ready", "abort", "destroy", "aborted:true"] : ["abort", "destroy"],
    );
    await app.close();
  });
}

for (const operation of ["stop", "close"] as const) {
  for (const fails of [false, true]) {
    test(`${operation} aborts before ${fails ? "failing" : "successful"} shutdown hooks`, async () => {
      const log: string[] = [];
      const app = createApp({
        providers: [
          {
            provide: "resource",
            inject: [APPLICATION_LIFECYCLE],
            useFactory(lifecycle: ApplicationLifecycle) {
              lifecycle.signal.addEventListener("abort", () => log.push("abort"));
              return {
                onApplicationShutdown() {
                  log.push("shutdown");
                  if (fails) throw new Error("shutdown failed");
                },
                onModuleDestroy() {
                  log.push("destroy");
                },
              };
            },
          },
        ],
      });
      await app.init();
      await app.start();
      const signal = app.get(APPLICATION_LIFECYCLE).signal;
      const stopping = app[operation]();
      expect(signal.aborted).toBe(true);
      if (fails) await expect(stopping).rejects.toBeInstanceOf(AggregateError);
      else await stopping;
      if (operation === "stop") await app.close();
      expect(log).toEqual(["abort", "shutdown", "destroy"]);
    });
  }
}

test("a hook failure during init or start rolls back resources", async () => {
  let disposed = 0;
  class BadInit {
    onModuleInit() {
      throw new Error("init failed");
    }
    dispose() {
      disposed++;
    }
  }
  metadata(BadInit);
  const initFailure = createApp({ providers: [BadInit] });
  // 只有一个实例，失败发生在 onModuleInit；rollback 会执行 dispose。
  await expect(initFailure.init()).rejects.toBeInstanceOf(LifecycleError);
  expect(initFailure.state).toBe("failed");
  expect(disposed).toBe(1);
  await initFailure.close();

  class BadBootstrap {
    onApplicationBootstrap() {
      throw new Error("bootstrap failed");
    }
    dispose() {
      disposed++;
    }
  }
  metadata(BadBootstrap);
  const startFailure = createApp({ providers: [BadBootstrap] });
  await startFailure.init();
  await expect(startFailure.start()).rejects.toBeInstanceOf(LifecycleError);
  expect(startFailure.state).toBe("failed");
  expect(disposed).toBe(2);
  await startFailure.close();

  class BadReady {
    onApplicationBootstrap() {
      disposed++;
    }
    onApplicationReady() {
      throw new Error("ready failed");
    }
    dispose() {
      disposed++;
    }
  }
  metadata(BadReady);
  const readyFailure = createApp({ providers: [BadReady] });
  await readyFailure.init();
  await expect(readyFailure.start()).rejects.toBeInstanceOf(LifecycleError);
  expect(readyFailure.state).toBe("failed");
  expect(disposed).toBe(4);
  await readyFailure.close();
});

test("ready hooks run after every bootstrap hook and before lifecycle callbacks", async () => {
  const log: string[] = [];
  const app = createApp({
    providers: [
      {
        provide: "late",
        useFactory: () => ({
          onApplicationBootstrap() {
            log.push("bootstrap:late");
          },
        }),
      },
      {
        provide: "early",
        inject: [APPLICATION_LIFECYCLE],
        useFactory(lifecycle: ApplicationLifecycle) {
          lifecycle.onReady(() => log.push("callback"));
          return {
            onApplicationBootstrap() {
              log.push("bootstrap:early");
            },
            async onApplicationReady() {
              await Promise.resolve();
              log.push("ready:early");
            },
          };
        },
      },
    ],
  });
  await app.init();
  await app.start();
  expect(log).toEqual(["bootstrap:late", "bootstrap:early", "ready:early", "callback"]);
  await app.close();
});

test("stop reports shutdown errors after attempting every hook", async () => {
  const events: string[] = [];
  class BrokenShutdown {
    onApplicationShutdown() {
      events.push("broken");
      throw new Error("shutdown failed");
    }
  }
  class HealthyShutdown {
    onApplicationShutdown() {
      events.push("healthy");
    }
  }
  metadata(BrokenShutdown);
  metadata(HealthyShutdown);
  const app = createApp({ providers: [BrokenShutdown, HealthyShutdown] });
  await app.init();
  await app.start();
  await expect(app.stop()).rejects.toBeInstanceOf(AggregateError);
  expect(events).toEqual(["healthy", "broken"]);
  expect(app.state).toBe("stopped");
  await app.close();
});

test("close is rejected while the application is still initializing", async () => {
  const gate = Promise.withResolvers<void>();
  const app = createApp({
    providers: [
      {
        provide: "slow",
        useFactory: async () => {
          await gate.promise;
          return {};
        },
      },
    ],
  });
  const initializing = app.init();
  await expect(app.close()).rejects.toBeInstanceOf(ApplicationStateError);
  gate.resolve();
  await initializing;
  await app.close();
});

test("supports Symbol.asyncDispose on Application and fallback Symbol.asyncDispose/Symbol.dispose on providers", async () => {
  const events: string[] = [];
  let appRef: ReturnType<typeof createApp> | undefined;
  {
    await using app = createApp({
      providers: [
        {
          provide: "sync-disposable",
          useFactory: () => ({
            [Symbol.dispose]() {
              events.push("sync");
            },
          }),
        },
        {
          provide: "async-disposable",
          useFactory: () => ({
            async [Symbol.asyncDispose]() {
              await Promise.resolve();
              events.push("async");
            },
          }),
        },
        {
          provide: "both-standard",
          useFactory: () => ({
            async [Symbol.asyncDispose]() {
              events.push("both-standard:async");
            },
            [Symbol.dispose]() {
              events.push("both-standard:sync");
            },
          }),
        },
        {
          provide: "dispose-priority",
          useFactory: () => ({
            dispose() {
              events.push("priority:dispose");
            },
            async [Symbol.asyncDispose]() {
              events.push("priority:async");
            },
            [Symbol.dispose]() {
              events.push("priority:sync");
            },
          }),
        },
      ],
    });
    appRef = app;
    await app.init();
  }
  expect(appRef!.state).toBe("stopped");
  expect(events).toEqual(["priority:dispose", "both-standard:async", "async", "sync"]);
});

test("errors in Symbol.asyncDispose and Symbol.dispose are aggregated as LifecycleError", async () => {
  const app = createApp({
    providers: [
      {
        provide: "bad-sync",
        useFactory: () => ({
          [Symbol.dispose]() {
            throw new Error("sync boom");
          },
        }),
      },
      {
        provide: "bad-async",
        useFactory: () => ({
          async [Symbol.asyncDispose]() {
            throw new Error("async boom");
          },
        }),
      },
    ],
  });
  await app.init();
  try {
    await app.close();
    throw new Error("expected AggregateError");
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    const phaseErrors = (error as AggregateError).errors;
    expect(phaseErrors).toHaveLength(1);
    const destroyErrors = (phaseErrors[0] as AggregateError).errors;
    expect(destroyErrors).toHaveLength(2);
    expect(destroyErrors[0]).toBeInstanceOf(LifecycleError);
    expect(destroyErrors[1]).toBeInstanceOf(LifecycleError);
  }
});

test("Application.close flushes buffered loggers after final state transition without closing or throwing", async () => {
  const log: string[] = [];
  let closedExternal = false;
  const bufferedLogger = {
    level: "debug" as const,
    debug(message: string, context?: Readonly<Record<string, unknown>>) {
      if (message === "application.state.changed") log.push(`state:${String(context?.to)}`);
    },
    info() {},
    warn() {},
    error() {},
    child() {
      return this;
    },
    async flush() {
      await Promise.resolve();
      log.push("flushed");
    },
    close() {
      closedExternal = true;
    },
  };
  const app = createApp({}, { logger: bufferedLogger });
  await app.init();
  await app.close();
  expect(log.slice(-2)).toEqual(["state:stopped", "flushed"]);
  expect(closedExternal).toBe(false);

  // 刷盘失败时不能影响 close() 结果，也不能掩盖关闭异常。
  let flushAttempts = 0;
  const failingLogger = {
    ...bufferedLogger,
    async flush() {
      flushAttempts++;
      throw new Error("disk full");
    },
  };
  const resilient = createApp({}, { logger: failingLogger });
  await resilient.init();
  await resilient.close();
  expect(resilient.state).toBe("stopped");
  expect(flushAttempts).toBe(1);

  const failingClose = createApp(
    {
      providers: [
        {
          provide: "bad",
          useFactory: () => ({
            dispose() {
              throw new Error("dispose failed");
            },
          }),
        },
      ],
    },
    { logger: failingLogger },
  );
  await failingClose.init();
  await expect(failingClose.close()).rejects.toBeInstanceOf(AggregateError);
  expect(flushAttempts).toBe(2);
});

test("H01/H03: synchronous abort reentrancy into stop()/close() shares promises, errors, and never prematurely destroys", async () => {
  // 1. Reentrant close() inside abort listener returns the exact same shared close promise
  {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    let reentrantClose: Promise<void> | undefined;
    const app = createApp({
      providers: [
        {
          provide: "svc",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lifecycle: ApplicationLifecycle) {
            lifecycle.signal.addEventListener("abort", () => {
              events.push("abort");
              reentrantClose = app.close();
            });
            return {
              async onApplicationShutdown() {
                events.push("shutdown:start");
                await gate.promise;
                events.push("shutdown:end");
              },
              onModuleDestroy() {
                events.push("destroy");
              },
            };
          },
        },
      ],
    });
    await app.init();
    await app.start();
    const outerClose = app.close();
    expect(reentrantClose).toBe(outerClose);
    await Promise.resolve();
    expect(events).toEqual(["abort", "shutdown:start"]);
    gate.resolve();
    await outerClose;
    expect(events).toEqual(["abort", "shutdown:start", "shutdown:end", "destroy"]);
    expect(app.state).toBe("stopped");
  }

  // 2. Reentrant close() triggered synchronously from stop()'s abort listener waits for shutdown and shares shutdown error
  {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    let reentrantClose: Promise<void> | undefined;
    const app = createApp({
      providers: [
        {
          provide: "svc",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lifecycle: ApplicationLifecycle) {
            lifecycle.signal.addEventListener("abort", () => {
              events.push("abort");
              reentrantClose = app.close();
            });
            return {
              async onApplicationShutdown() {
                events.push("shutdown:start");
                await gate.promise;
                events.push("shutdown:fail");
                throw new Error("shutdown-boom");
              },
              onModuleDestroy() {
                events.push("destroy");
              },
            };
          },
        },
      ],
    });
    await app.init();
    await app.start();
    const stopPromise = app.stop();
    expect(reentrantClose).toBeDefined();
    await Promise.resolve();
    // destroy must NOT have run while shutdown is still pending
    expect(events).toEqual(["abort", "shutdown:start"]);
    gate.resolve();
    await expect(stopPromise).rejects.toBeInstanceOf(AggregateError);
    await expect(reentrantClose!).rejects.toBeInstanceOf(AggregateError);
    expect(events).toEqual(["abort", "shutdown:start", "shutdown:fail", "destroy"]);
    expect(app.state).toBe("stopped");
  }

  // 3. Concurrent stop() and close() share shutdown errors and keep state "stopping" until destroy finishes
  {
    const events: string[] = [];
    const shutdownGate = Promise.withResolvers<void>();
    const destroyGate = Promise.withResolvers<void>();
    const app = createApp({
      providers: [
        {
          provide: "svc",
          useFactory: () => ({
            async onApplicationShutdown() {
              events.push("shutdown:start");
              await shutdownGate.promise;
              events.push("shutdown:fail");
              throw new Error("concurrent-shutdown-error");
            },
            async onModuleDestroy() {
              events.push("destroy:start");
              await destroyGate.promise;
              events.push("destroy:end");
            },
          }),
        },
      ],
    });
    await app.init();
    await app.start();
    const stopP = app.stop();
    const closeP = app.close();
    await Promise.resolve();
    expect(events).toEqual(["shutdown:start"]);
    shutdownGate.resolve();
    await expect(stopP).rejects.toBeInstanceOf(AggregateError);
    // close() is still destroying; app must still be "stopping", not prematurely "stopped"
    expect(app.state).toBe("stopping");
    destroyGate.resolve();
    await expect(closeP).rejects.toBeInstanceOf(AggregateError);
    expect(events).toEqual(["shutdown:start", "shutdown:fail", "destroy:start", "destroy:end"]);
    expect(app.state).toBe("stopped");
  }

  // 4. Reentrant stop() inside stop()'s abort listener returns the exact same shared stop promise
  {
    let shutdownCalls = 0;
    const gate = Promise.withResolvers<void>();
    let reentrantStop: Promise<void> | undefined;
    const app = createApp({
      providers: [
        {
          provide: "svc",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lifecycle: ApplicationLifecycle) {
            lifecycle.signal.addEventListener("abort", () => {
              reentrantStop = app.stop();
            });
            return {
              async onApplicationShutdown() {
                shutdownCalls++;
                await gate.promise;
              },
            };
          },
        },
      ],
    });
    await app.init();
    await app.start();
    const outerStop = app.stop();
    expect(reentrantStop).toBe(outerStop);
    gate.resolve();
    await outerStop;
    expect(shutdownCalls).toBe(1);
    expect(app.state).toBe("stopped");
    await app.close();
  }

  // 5. close() first on a running app -> synchronous abort listener calls stop():
  //    shares in-flight shutdown (both succeed or share AggregateError) and preserves post-stop rejection.
  for (const shouldFail of [false, true]) {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    let reentrantStop: Promise<void> | undefined;
    const app = createApp({
      providers: [
        {
          provide: "svc",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lifecycle: ApplicationLifecycle) {
            lifecycle.signal.addEventListener("abort", () => {
              events.push("abort");
              reentrantStop = app.stop();
            });
            return {
              async onApplicationShutdown() {
                events.push("shutdown:start");
                await gate.promise;
                events.push(shouldFail ? "shutdown:fail" : "shutdown:end");
                if (shouldFail) throw new Error("close-first-shutdown-error");
              },
              onModuleDestroy() {
                events.push("destroy");
              },
            };
          },
        },
      ],
    });
    await app.init();
    await app.start();

    const closeP = app.close();
    expect(reentrantStop).toBeDefined();
    await Promise.resolve();
    // Shutdown started once and destroy has NOT run yet while shutdown is pending.
    expect(events).toEqual(["abort", "shutdown:start"]);
    gate.resolve();

    if (shouldFail) {
      await expect(reentrantStop!).rejects.toBeInstanceOf(AggregateError);
      await expect(closeP).rejects.toBeInstanceOf(AggregateError);
      expect(events).toEqual(["abort", "shutdown:start", "shutdown:fail", "destroy"]);
    } else {
      await expect(reentrantStop!).resolves.toBeUndefined();
      await expect(closeP).resolves.toBeUndefined();
      expect(events).toEqual(["abort", "shutdown:start", "shutdown:end", "destroy"]);
    }
    expect(app.state).toBe("stopped");
    // Post-close stop() must still reject with ApplicationStateError!
    await expect(app.stop()).rejects.toBeInstanceOf(ApplicationStateError);
  }

  // 6. close() on an initialized (never started) app: stop() inside abort listener still rejects.
  {
    let reentrantStop: Promise<void> | undefined;
    const app = createApp({
      providers: [
        {
          provide: "svc",
          inject: [APPLICATION_LIFECYCLE],
          useFactory(lifecycle: ApplicationLifecycle) {
            lifecycle.signal.addEventListener("abort", () => {
              reentrantStop = app.stop();
            });
            return {};
          },
        },
      ],
    });
    await app.init();
    await app.close();
    await expect(reentrantStop!).rejects.toBeInstanceOf(ApplicationStateError);
  }
});
