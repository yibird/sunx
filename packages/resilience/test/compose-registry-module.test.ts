import { describe, expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  EVENT_BUS,
  Injectable,
  type EventBus,
} from "@sunxjs/core";
import {
  bulkhead,
  circuitBreaker,
  compose,
  createResilienceRegistry,
  fallback,
  pipeline,
  rateLimiter,
  RESILIENCE_EVENTS,
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceModule,
  ResiliencePipeline,
  ResiliencePolicyNotFoundError,
  ResilienceRegistry,
  retry,
  timeout,
  type ResilienceContext,
  type ResilienceObservation,
  type ResiliencePolicy,
} from "../index.ts";

describe("compose() & pipeline()", () => {
  test("executes outer-to-inner (fallback -> retry -> circuitBreaker -> timeout) preserving attempt and AbortSignal", async () => {
    const order: string[] = [];
    const attemptSeen: number[] = [];

    const pipe = pipeline("payment-api")
      .use(
        fallback({
          name: "fb",
          handler: () => {
            order.push("fallback");
            return "degraded";
          },
        }),
        retry({ name: "rt", maxAttempts: 3, baseDelay: 1, jitter: "none" }),
        circuitBreaker({ name: "cb", failureThreshold: 5 }),
        timeout({ name: "to", timeout: 20 }),
      )
      .build();

    // 前 2 次单次超时，第 3 次成功
    let calls = 0;
    const recovered = await pipe.execute(async (ctx) => {
      calls += 1;
      attemptSeen.push(ctx.attempt);
      expect(ctx.policyName).toBe("payment-api");
      if (calls < 3) {
        await Bun.sleep(40);
      }
      return "paid";
    });

    expect(recovered).toBe("paid");
    expect(attemptSeen).toEqual([1, 2, 3]);
    expect(order).toEqual([]);

    // 连续 3 次超时后触发最外层 fallback
    const degraded = await pipe.execute(async () => {
      await Bun.sleep(40);
      return "never";
    });
    expect(degraded).toBe("degraded");
    expect(order).toEqual(["fallback"]);

    const snap = pipe.snapshot();
    expect(snap.name).toBe("payment-api");
    expect(snap.kind).toBe("pipeline");
    expect(pipe.policies.length).toBe(4);
    await pipe.dispose();
  });

  test("compose() validates non-empty policies and aggregates dispose errors", async () => {
    expect(() => compose()).toThrow(ResilienceConfigurationError);
    expect(() => new ResiliencePipeline("p", [null as never])).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => pipeline().use(null as never)).toThrow(ResilienceConfigurationError);

    const p1: ResiliencePolicy = {
      name: "p1",
      kind: "timeout",
      execute: async <T>(fn: (ctx: ResilienceContext) => T | Promise<T>) =>
        fn({ signal: new AbortController().signal, attempt: 1, policyName: "p1" }),
      dispose: () => {
        throw new Error("e1");
      },
    };
    const p2: ResiliencePolicy = {
      name: "p2",
      kind: "timeout",
      execute: async <T>(fn: (ctx: ResilienceContext) => T | Promise<T>) =>
        fn({ signal: new AbortController().signal, attempt: 1, policyName: "p2" }),
      dispose: () => {
        throw new Error("e2");
      },
    };
    await expect(compose(p1, p2).dispose()).rejects.toBeInstanceOf(AggregateError);
    await expect(compose(p1).dispose()).rejects.toThrow("e1");
  });
});

describe("ResilienceRegistry & ResilienceModule", () => {
  test("manages named policies, convenience factories, snapshots, and lifecycle disposal", async () => {
    const observations: ResilienceObservation[] = [];
    const registry = createResilienceRegistry({
      observer: {
        onObservation: (obs) => {
          observations.push(obs);
        },
      },
      policies: {
        fastTimeout: (hooks) => timeout({ ...hooks, name: "fast", timeout: 50 }),
      },
    });

    expect(registry.has("fastTimeout")).toBe(true);
    expect(registry.names()).toEqual(["fastTimeout"]);
    expect(await registry.execute("fastTimeout", () => "ok")).toBe("ok");
    expect(observations.length).toBeGreaterThanOrEqual(1);

    // 便捷工厂方法均自动注入共享 hooks
    const bh = registry.bulkhead({ name: "bh", maxConcurrent: 2 });
    const rl = registry.rateLimiter({ name: "rl", limit: 5, window: 1000 });
    const cb = registry.circuitBreaker({ name: "cb", failureThreshold: 2 });
    const rt = registry.retry({ name: "rt", maxAttempts: 2, baseDelay: 1 });
    const fb = registry.fallback(() => "fb");
    const hg = registry.hedge({ name: "hg", delay: 20 });
    const to = registry.timeout(50);

    registry.register("bundle", compose(fb, rt, cb, bh, rl, hg, to));
    expect(() => registry.register("bundle", to)).toThrow(ResilienceConfigurationError);
    registry.register("bundle", to, { overwrite: true });
    expect(registry.find("missing")).toBeUndefined();
    expect(() => registry.get("missing")).toThrow(ResiliencePolicyNotFoundError);

    const snaps = registry.snapshots();
    expect(Object.keys(snaps)).toContain("fastTimeout");
    expect(Object.keys(snaps)).toContain("bundle");

    expect(await registry.unregister("bundle", { dispose: true })).toBe(true);
    expect(await registry.unregister("bundle")).toBe(false);

    await using disposable = createResilienceRegistry({
      policies: { b: bulkhead({ maxConcurrent: 1 }) },
    });
    expect(disposable.has("b")).toBe(true);

    // 测试旁路隔离：抛错的 logger / eventBus / observer 均不影响策略正常执行
    const hostileLogger = {
      level: "debug" as const,
      debug: () => {
        throw new Error("log debug fail");
      },
      info: () => {
        throw new Error("log info fail");
      },
      warn: () => {
        throw new Error("log warn fail");
      },
      error: () => {
        throw new Error("log error fail");
      },
      child: () => hostileLogger,
    };
    const hostileBus = {
      on: () => () => undefined,
      once: () => () => undefined,
      off: () => undefined,
      emit: () => {
        throw new Error("bus fail");
      },
      emitAsync: async () => {
        throw new Error("bus async fail");
      },
      listenerCount: () => 0,
      clear: () => undefined,
    };
    const hostileObserver = {
      onObservation: () => {
        throw new Error("sync obs fail");
      },
    };
    const asyncHostileObserver = {
      onObservation: async () => {
        throw new Error("async obs fail");
      },
    };
    const isolatedReg = createResilienceRegistry({
      logger: hostileLogger,
      eventBus: hostileBus,
      observers: [hostileObserver, asyncHostileObserver],
    });
    const isolatedHedge = isolatedReg.hedge({ delay: 5, maxHedges: 1 });
    expect(
      await isolatedHedge.execute(async ({ attempt }) => {
        if (attempt === 1) await Bun.sleep(30);
        return "survived";
      }),
    ).toBe("survived");
    const isolatedCb = isolatedReg.circuitBreaker({ failureThreshold: 1 });
    await expect(
      isolatedCb.execute(() => {
        throw new Error("trip");
      }),
    ).rejects.toThrow("trip");
    const isolatedRl = isolatedReg.rateLimiter({
      limit: 1,
      window: 1000,
      failureMode: "fail-closed",
      store: {
        name: "bad",
        consume: async () => {
          throw new Error("store down");
        },
        reset: async () => undefined,
      },
    });
    await expect(isolatedRl.execute(() => "x")).rejects.toThrow();
    await isolatedReg.close();

    // 字符串/空 abort reason 同样转化为 AbortError
    const stringAc = new AbortController();
    stringAc.abort("string reason");
    await expect(
      timeout(50).execute(() => "no", { signal: stringAc.signal }),
    ).rejects.toMatchObject({
      name: "AbortError",
      message: "string reason",
    });
    const emptyAc = new AbortController();
    emptyAc.abort("");
    await expect(timeout(50).execute(() => "no", { signal: emptyAc.signal })).rejects.toMatchObject(
      {
        name: "AbortError",
      },
    );

    await registry.close();
    await registry.close();
    expect(() => registry.get("fastTimeout")).toThrow(ResilienceClosedError);
  });

  test("ResilienceModule.forRoot and forRootAsync wire Core LOGGER, EVENT_BUS and shutdown lifecycle", async () => {
    const observedEvents: string[] = [];

    @Injectable(ResilienceRegistry, EVENT_BUS)
    class PaymentService {
      constructor(
        readonly resilience: ResilienceRegistry,
        readonly events: EventBus,
      ) {
        this.events.on(RESILIENCE_EVENTS.CircuitOpened, () => {
          observedEvents.push(RESILIENCE_EVENTS.CircuitOpened);
        });
      }

      charge(shouldFail: boolean) {
        return this.resilience.execute("payment", () => {
          if (shouldFail) throw new Error("gateway down");
          return "charged";
        });
      }
    }

    const app = createApp(
      defineModule({
        imports: [
          ResilienceModule.forRoot({
            policies: {
              payment: (hooks) =>
                circuitBreaker({ ...hooks, name: "payment", failureThreshold: 1 }),
            },
          }),
        ],
        providers: [PaymentService],
      }),
    );

    await app.init();
    const svc = app.get(PaymentService);
    expect(await svc.charge(false)).toBe("charged");
    await expect(svc.charge(true)).rejects.toThrow("gateway down");
    expect(observedEvents).toEqual([RESILIENCE_EVENTS.CircuitOpened]);
    await app.close();

    // forRootAsync
    const LIMIT_TOKEN = createToken<number>("TEST_LIMIT");
    const configMod = defineModule({
      providers: [{ provide: LIMIT_TOKEN, useValue: 2 }],
      exports: [LIMIT_TOKEN],
    });
    const asyncApp = createApp(
      defineModule({
        imports: [
          ResilienceModule.forRootAsync({
            imports: [configMod],
            inject: [LIMIT_TOKEN],
            useFactory: async (limit) => ({
              policies: {
                api: (hooks) => rateLimiter({ ...hooks, name: "api", limit, window: 1000 }),
              },
            }),
          }),
        ],
      }),
    );
    await asyncApp.init();
    const reg = asyncApp.get(ResilienceRegistry);
    expect(await reg.execute("api", () => 1)).toBe(1);
    expect(await reg.execute("api", () => 2)).toBe(2);
    await expect(reg.execute("api", () => 3)).rejects.toThrow();
    await asyncApp.close();

    // 模块配置校验
    expect(() => ResilienceModule.forRoot(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => ResilienceModule.forRootAsync(null as never)).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => ResilienceModule.forRootAsync({ useFactory: null as never })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() =>
      ResilienceModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never }),
    ).toThrow(ResilienceConfigurationError);
    expect(() =>
      ResilienceModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
    ).toThrow(ResilienceConfigurationError);
  });

  test("compose() and pipeline() preserve exact return type union with fallback/retry/timeout without widening to unknown", async () => {
    type Primary = { readonly ok: true; readonly source: "primary" };
    type Degraded = { readonly ok: false; readonly source: "fallback" };
    type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

    const guarded = compose(
      fallback({ handler: (): Degraded => ({ ok: false, source: "fallback" }) }),
      retry({ maxAttempts: 2, baseDelay: 1, jitter: "none" }),
      timeout(50),
    );
    const res1 = await guarded.execute(async (): Promise<Primary> => ({
      ok: true,
      source: "primary",
    }));
    const _check1: AssertExact<typeof res1, Primary | Degraded> = true;
    expect(_check1).toBe(true);
    expect(res1.ok).toBe(true);
    expect(res1.source).toBe("primary");

    const res2 = await guarded.execute(async (): Promise<Primary> => {
      throw new Error("boom");
    });
    expect(res2.ok).toBe(false);
    expect(res2.source).toBe("fallback");

    // Policies without fallback must NOT widen T to unknown
    const noFallback = compose(
      retry({ maxAttempts: 2, baseDelay: 1, jitter: "none" }),
      timeout(50),
    );
    const num = await noFallback.execute(async () => 42);
    const _check2: AssertExact<typeof num, number> = true;
    expect(_check2).toBe(true);
    expect(num + 1).toBe(43);

    // Nested compose preserves inner pipeline's fallback type
    const nested = compose(guarded, bulkhead({ maxConcurrent: 2 }));
    const res3 = await nested.execute(async (): Promise<Primary> => ({
      ok: true,
      source: "primary",
    }));
    const _check3: AssertExact<typeof res3, Primary | Degraded> = true;
    expect(_check3).toBe(true);
    expect(res3.source).toBe("primary");
  });
});
