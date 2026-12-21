import { afterEach, expect, test } from "bun:test";
import { createApp, createToken, defineModule, type Application } from "@sunxjs/core";
import { Cache, CacheConfigurationError, CacheError, CacheModule } from "../index.ts";
import { TestNotifier, TestStore } from "./helpers.ts";

const apps: Application[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

test("CacheModule registers Cache as a normal Core provider and closes it with the app", async () => {
  const cacheModule = CacheModule.forRoot({ namespace: "app" });
  const consumer = {
    provide: "consumer",
    inject: [Cache],
    useFactory: (cache: Cache) => ({ cache }),
  };
  const feature = defineModule({ name: "Feature", imports: [cacheModule], providers: [consumer] });
  const app = createApp({ name: "Root", imports: [feature, cacheModule] });
  apps.push(app);

  await app.init();
  await app.start();
  const cache = app.get(Cache);
  await cache.set("user:1", { id: 1 });
  expect(await cache.get("user:1")).toEqual({ id: 1 });
  expect(app.module(feature).get<{ cache: Cache }>("consumer").cache).toBe(cache);
  expect(cache.namespace).toBe("app");

  await app.stop();
  expect(cache.closed).toBe(true);
  await expect(cache.get("user:1")).rejects.toBeInstanceOf(CacheError);
  await app.close();
});

test("CacheModule exposes only forRoot/forRootAsync", () => {
  expect("register" in CacheModule).toBe(false);
});

test("CacheModule.forRootAsync builds options from container providers", async () => {
  const CONFIG = createToken<{ namespace: string; ttl: number }>("test:cache-config");
  const configModule = defineModule({
    name: "CacheConfig",
    providers: [{ provide: CONFIG, useValue: { namespace: "async-cache", ttl: 1_000 } }],
    exports: [CONFIG],
  });
  const cacheModule = CacheModule.forRootAsync({
    imports: [configModule],
    inject: [CONFIG],
    useFactory: async (config: { namespace: string; ttl: number }) => ({
      namespace: config.namespace,
      defaultTtl: config.ttl,
    }),
  });
  const consumer = {
    provide: "consumer",
    inject: [Cache],
    useFactory: (cache: Cache) => ({ cache }),
  };
  const feature = defineModule({ name: "Feature", imports: [cacheModule], providers: [consumer] });
  const app = createApp({ name: "Root", imports: [feature, cacheModule] });
  apps.push(app);

  await app.init();
  await app.start();
  const cache = app.get(Cache);
  expect(cache.namespace).toBe("async-cache");
  await cache.set("key", "value");
  expect(await cache.get("key")).toBe("value");
});

test("CacheModule.forRootAsync rejects invalid options or non-object factory results", async () => {
  expect(() => CacheModule.forRootAsync(null as never)).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRootAsync(undefined as never)).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRootAsync([] as never)).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRootAsync("bad" as never)).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRootAsync({} as never)).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRootAsync({ useFactory: "bad" as never })).toThrow(
    CacheConfigurationError,
  );
  expect(() =>
    CacheModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
  ).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRootAsync({ useFactory: () => ({}), inject: {} as never })).toThrow(
    CacheConfigurationError,
  );

  for (const invalid of [null, "bad", 42, []] as unknown[]) {
    const cacheModule = CacheModule.forRootAsync({
      useFactory: () => invalid as never,
    });
    const app = createApp({ name: "InvalidAsync", imports: [cacheModule] });
    apps.push(app);
    const error = await app.init().catch((cause) => cause);
    expect(error?.cause ?? error).toBeInstanceOf(CacheConfigurationError);
  }
});

test("CacheModule closes subscriptions and owned resources on app.init() rollback", async () => {
  const notifier = new TestNotifier();
  const remote = new TestStore();
  let createdCache: Cache | undefined;
  const cacheModule = CacheModule.forRoot({
    namespace: "rollback-init",
    local: { sweepIntervalMs: 50 },
    remote: { store: remote },
    consistency: { notifier },
  });
  const failingModule = defineModule({
    name: "FailingInit",
    imports: [cacheModule],
    providers: [
      {
        provide: "failing",
        inject: [Cache],
        useFactory: (cache: Cache) => {
          createdCache = cache;
          return {
            onModuleInit() {
              throw new Error("init failed");
            },
          };
        },
      },
    ],
  });
  const app = createApp({ name: "InitRollback", imports: [cacheModule, failingModule] });
  apps.push(app);

  await expect(app.init()).rejects.toThrow();
  expect(createdCache?.closed).toBe(true);
  expect(notifier.subscribeCalls).toBe(1);
  expect(notifier.unsubscribeCalls).toBe(1);
  expect(notifier.subscribers.size).toBe(0);
});

test("CacheModule closes subscriptions and owned resources on app.start() rollback", async () => {
  const notifier = new TestNotifier();
  const remote = new TestStore();
  const cacheModule = CacheModule.forRoot({
    namespace: "rollback-start",
    local: { sweepIntervalMs: 50 },
    remote: { store: remote },
    consistency: { notifier },
  });
  const failingStart = defineModule({
    name: "FailingStart",
    imports: [cacheModule],
    providers: [
      {
        provide: "failing-start",
        inject: [Cache],
        useFactory: () => ({
          onApplicationBootstrap() {
            throw new Error("bootstrap failed");
          },
        }),
      },
    ],
  });
  const app = createApp({ name: "StartRollback", imports: [cacheModule, failingStart] });
  apps.push(app);

  await app.init();
  const cache = app.get(Cache);
  expect(cache.closed).toBe(false);
  expect(notifier.subscribeCalls).toBe(1);

  await expect(app.start()).rejects.toThrow();
  expect(cache.closed).toBe(true);
  expect(notifier.unsubscribeCalls).toBe(1);
  expect(notifier.subscribers.size).toBe(0);
});

test("CacheModule.forRoot validates options eagerly and forRootAsync accepts optional() dependency", async () => {
  expect(() => CacheModule.forRoot({ namespace: "bad:ns" })).toThrow(CacheConfigurationError);
  expect(() => CacheModule.forRoot({ maxKeyLength: 0 })).toThrow(CacheConfigurationError);

  const OPTIONAL_CFG = createToken<{ namespace: string }>("test:cache-optional-cfg");
  const cacheModule = CacheModule.forRootAsync({
    inject: [{ token: OPTIONAL_CFG, optional: true }] as const,
    useFactory: (cfg) => ({ namespace: cfg?.namespace ?? "fallback-ns" }),
  });
  const app = createApp({ name: "CacheOptionalDep", imports: [cacheModule] });
  apps.push(app);
  await app.init();
  expect(app.get(Cache).namespace).toBe("fallback-ns");
});
