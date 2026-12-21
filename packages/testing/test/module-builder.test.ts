import { describe, expect, test } from "bun:test";
import { createToken, defineModule, Injectable, Module } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import {
  createTestApp,
  createTestClock,
  request,
  Test,
  TEST_CLOCK,
  TestingConfigurationError,
  type SpyFn,
} from "../index.ts";

describe("Test.createTestingModule() & createTestApp()", () => {
  test("compiles @Module class with overrideProvider (useValue/useClass/useFactory/useAlias)", async () => {
    const A = createToken<string>("test:a");
    const B = createToken<{ value: string }>("test:b");
    const C = createToken<string>("test:c");
    const D = createToken<string>("test:d");
    const E = createToken<string>("test:e");

    @Injectable()
    class FakeB {
      value = "class-b";
    }

    @Module({
      providers: [
        { provide: A, useValue: "orig-a" },
        { provide: B, useValue: { value: "orig-b" } },
        { provide: C, useValue: "orig-c" },
        { provide: D, useValue: "orig-d" },
        { provide: E, useValue: "target-e" },
      ],
      exports: [A, B, C, D, E],
    })
    class RootModule {}

    await using app = await Test.createTestingModule(RootModule)
      .overrideProvider(A)
      .useValue("val-a")
      .overrideProvider(B)
      .useClass(FakeB)
      .overrideProvider(C)
      .useFactory((e: string) => `factory-${e}`, { inject: [E] as const })
      .overrideProvider(D)
      .useAlias(E)
      .compile();

    expect(app.get(A)).toBe("val-a");
    expect(app.get(B).value).toBe("class-b");
    expect(app.get(C)).toBe("factory-target-e");
    expect(app.get(D)).toBe("target-e");
  });

  test("supports overrideModule() and keeps root private providers accessible", async () => {
    const DB = createToken<string>("test:db");
    const PRIVATE = createToken<string>("test:private");

    const RealDb = defineModule({
      name: "RealDb",
      providers: [{ provide: DB, useValue: "postgres" }],
      exports: [DB],
    });
    const FakeDb = defineModule({
      name: "FakeDb",
      providers: [{ provide: DB, useValue: "sqlite-memory" }],
      exports: [DB],
    });
    const AppMod = defineModule({
      name: "AppMod",
      imports: [RealDb],
      providers: [{ provide: PRIVATE, useValue: "secret" }],
    });

    await using app = await Test.createTestingModule(AppMod)
      .overrideModule(RealDb)
      .useModule(FakeDb)
      .compile();

    expect(app.get(DB)).toBe("sqlite-memory");
    expect(app.get(PRIVATE)).toBe("secret");
  });

  test("supports inline metadata with controllers (auto-wires @sunxjs/http and TEST_CLOCK)", async () => {
    const clock = createTestClock(1_800_000_000_000);

    @Injectable()
    class GreetingService {
      greet(name: string) {
        return `hello ${name}`;
      }
    }

    @Injectable(GreetingService)
    @Controller("/greetings")
    class GreetingController {
      constructor(private readonly service: GreetingService) {}

      @Get("/")
      hello() {
        return { message: this.service.greet("sunx") };
      }
    }

    await using app = await Test.createTestingModule({
      prefix: "/api",
      controllers: [GreetingController],
      providers: [GreetingService],
    })
      .useClock(clock)
      .overrideProvider(GreetingService)
      .useValue({ greet: (name: string) => `mocked ${name}` })
      .compile();

    expect(app.get(TEST_CLOCK)()).toBe(1_800_000_000_000);
    await request(app).get("/api/greetings").expect(200).expectJson({ message: "mocked sunx" });
  });

  test("supports useMocker(), useAutoMocker(), and createTestApp()", async () => {
    const DEP_A = createToken<{ fetch(id: string): string }>("test:dep-a");
    const DEP_B = createToken<{ ping(): string }>("test:dep-b");

    @Injectable(DEP_A, DEP_B)
    class Service {
      constructor(
        readonly a: { fetch(id: string): string },
        readonly b: { ping(): string },
      ) {}
    }

    await using app = await Test.createTestingModule(
      defineModule({ name: "AutoMockRoot", providers: [Service] }),
    )
      .useAutoMocker((token) => (token === DEP_B ? { ping: () => "pong" } : undefined))
      .compile();

    const svc = app.get(Service);
    const fetchSpy = svc.a.fetch as unknown as SpyFn;
    fetchSpy.mockReturnValue("item-42");
    expect(svc.a.fetch("42")).toBe("item-42");
    expect(fetchSpy.callCount).toBe(1);
    expect(fetchSpy.lastArgs).toEqual(["42"]);
    expect(svc.b.ping()).toBe("pong");

    await using app2 = await createTestApp(
      defineModule({ name: "OneStep", providers: [Service] }),
      {
        mocker: (token) =>
          token === DEP_A
            ? { fetch: () => "a" }
            : token === DEP_B
              ? { ping: () => "b" }
              : undefined,
      },
    );
    expect(app2.get(Service).a.fetch("1")).toBe("a");
    expect(app2.get(Service).b.ping()).toBe("b");
  });

  test("rejects invalid builder inputs", () => {
    expect(() => Test.createTestingModule(null as any)).toThrow(TestingConfigurationError);
    expect(() =>
      Test.createTestingModule(defineModule({ name: "X" })).useMocker("nope" as any),
    ).toThrow(TestingConfigurationError);
  });

  test("exposes TEST_CLOCK across @Module class, DynamicModule, defineModule, and child modules while preserving app.module()", async () => {
    const CHILD_CLOCK = createToken<number>("test:child-clock");
    const clock = createTestClock(1_900_000_000_000);

    @Module({
      providers: [
        {
          provide: CHILD_CLOCK,
          useFactory: (c: typeof clock) => c.now(),
          inject: [TEST_CLOCK] as const,
        },
      ],
      exports: [CHILD_CLOCK],
    })
    class ChildModule {}

    @Module({ imports: [ChildModule] })
    class ClassRoot {}

    const PlainRoot = defineModule({ name: "PlainRoot", imports: [ChildModule] });
    const DynamicRoot = {
      module: ClassRoot,
      providers: [],
    };

    for (const root of [ClassRoot, PlainRoot, DynamicRoot]) {
      await using app = await Test.createTestingModule(root).useClock(clock).compile();
      expect(app.get(TEST_CLOCK)).toBe(clock);
      expect(app.get(CHILD_CLOCK)).toBe(1_900_000_000_000);
      expect(app.module(root).get(TEST_CLOCK)).toBe(clock);
      expect(app.module(ChildModule).get(CHILD_CLOCK)).toBe(1_900_000_000_000);
    }

    // TEST_CLOCK remains valid even when useAutoMocker() is enabled
    await using autoMocked = await Test.createTestingModule(ClassRoot)
      .useClock(clock)
      .useAutoMocker()
      .compile();
    expect(autoMocked.get(TEST_CLOCK)).toBe(clock);
    expect(autoMocked.get(CHILD_CLOCK)).toBe(1_900_000_000_000);
  });

  test("deduplicates repeated overrideProvider and overrideModule with last-write-wins", async () => {
    const VALUE = createToken<string>("test:override-value");
    const DB = createToken<string>("test:override-db");

    const RealDb = defineModule({
      name: "RealDb",
      providers: [{ provide: DB, useValue: "real" }],
      exports: [DB],
    });
    const FakeDb1 = defineModule({
      name: "FakeDb1",
      providers: [{ provide: DB, useValue: "fake-1" }],
      exports: [DB],
    });
    const FakeDb2 = defineModule({
      name: "FakeDb2",
      providers: [{ provide: DB, useValue: "fake-2" }],
      exports: [DB],
    });
    const Root = defineModule({
      name: "Root",
      imports: [RealDb],
      providers: [{ provide: VALUE, useValue: "orig" }],
    });

    await using app = await Test.createTestingModule(Root)
      .overrideProvider(VALUE)
      .useValue("first")
      .overrideProvider(VALUE)
      .useValue("second")
      .overrideModule(RealDb)
      .useModule(FakeDb1)
      .overrideModule(RealDb)
      .useModule(FakeDb2)
      .compile();

    expect(app.get(VALUE)).toBe("second");
    expect(app.get(DB)).toBe("fake-2");
  });

  test("TestingApp.bootstrap() and compile({ bootstrap: true }) precompile HTTP routes and no-op without HTTP", async () => {
    @Injectable()
    class PlainService {
      ok() {
        return true;
      }
    }

    await using plainApp = await Test.createTestingModule(
      defineModule({ name: "PlainNoHttp", providers: [PlainService] }),
    ).compile({ bootstrap: true });
    expect(await plainApp.bootstrap()).toBe(plainApp);
    expect(plainApp.get(PlainService).ok()).toBe(true);

    @Injectable()
    @Controller("/boot")
    class BootController {
      @Get("/")
      check() {
        return { ready: true };
      }
    }

    await using httpApp = await Test.createTestingModule({
      controllers: [BootController],
    }).compile({ bootstrap: true });
    expect(await httpApp.bootstrap()).toBe(httpApp);
    await request(httpApp).get("/boot").expect(200).expectJson({ ready: true });

    await using oneStep = await createTestApp(
      { controllers: [BootController] },
      { bootstrap: true },
    );
    await request(oneStep).get("/boot").expect(200).expectJson({ ready: true });
  });
});
