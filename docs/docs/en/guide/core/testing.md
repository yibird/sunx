# Testing

`@sunxjs/testing` is Sunx's **zero-third-party-runtime-dependency** testing harness (only `@sunxjs/core` is required; `@sunxjs/http` is an optional peer dependency). Decoupled from `bun:test` or any specific runner, it provides isolated unit testing, zero-port HTTP/Cookie assertions, ephemeral real TCP/WS servers, a unified virtual clock, and event recording out of the box.

> This chapter walks through `@sunxjs/testing` fundamentals. For the complete infrastructure in-memory test-double matrix and custom driver `/testing` contract suites, see [Testing & Contract Verification](/en/reference/testing).

## 1. Isolated Unit & Module Testing

### `Test.createTestingModule()` and `createTestApp()`

There are two entrypoints to assemble a test app:

- **`Test.createTestingModule(rootOrMetadata)`** (`TestingModuleBuilder`): chainable builder best suited for provider overrides, whole-module replacement, auto-mocking, and custom loggers/clocks.
- **`createTestApp(rootOrMetadata, options?)`**: one-step helper that delegates to `TestingModuleBuilder` and returns `Promise<TestingApp>`.

The input shape selects the assembly mode:

- **Passing a `@Module` class, `defineModule()` object, or `DynamicModule`**: preserves the original root module reference, so private root providers are readable via `app.get()` just like `createApp(Root)`.
- **Passing inline `TestingModuleMetadata`** (`controllers`, `gateways`, `middleware`, `prefix`, `http`): auto-wires `HttpModule.forRoot(...)` and automatically registers `TEST_CLOCK`.

### Overriding Providers, Whole Modules & Auto-Mocking

| Builder Method | Purpose |
|---|---|
| `.overrideProvider(token)` | Chainable `.useValue(val)`, `.useClass(Ctor, { inject?, scope?, eager? })`, `.useFactory(fn, { inject?, scope?, eager? })`, and `.useAlias(aliasToken)` |
| `.overrideModule(TargetModule).useModule(FakeModule)` | Replaces `TargetModule` across the entire dependency graph at compile time (also matches a `DynamicModule` base module) |
| `.useMocker(fn)` | Fallback mock factory for missing non-optional dependencies (return `undefined` to decline) |
| `.useAutoMocker(custom?)` | Enables lazy spy-proxy mocking: falls back to `createAutoMock()` whenever `custom` (function or `Map`) does not match |
| `.useLogger(logger)` / `.useConfig(config)` / `.useClock(clock)` | Injects a test logger, config, or custom `TestClock` |
| `.compile({ start?, closeTimeout?, diagnostics? })` | Compiles and runs `init()` (optionally `start: true`), returning a `TestingApp` supporting `await using` |

```ts
import { expect, test } from "bun:test";
import { createToken, defineModule, Injectable } from "@sunxjs/core";
import { Test, createAutoMock, createSpy, createTestApp, type SpyFn } from "@sunxjs/testing";

const PAYMENT_GATEWAY = createToken<{ charge(amount: number): Promise<string> }>("PAYMENT_GATEWAY");
const AUDIT_LOG = createToken<{ record(event: string): void }>("AUDIT_LOG");

const RealDbModule = defineModule({
  name: "RealDb",
  providers: [{ provide: "DB_URL", useValue: "postgres://prod" }],
  exports: ["DB_URL"],
});
const FakeDbModule = defineModule({
  name: "FakeDb",
  providers: [{ provide: "DB_URL", useValue: "memory://test" }],
  exports: ["DB_URL"],
});

@Injectable("DB_URL", PAYMENT_GATEWAY, AUDIT_LOG)
class OrderService {
  constructor(
    private readonly dbUrl: string,
    private readonly gateway: { charge(amount: number): Promise<string> },
    private readonly audit: { record(event: string): void },
  ) {}

  async place(amount: number) {
    const receipt = await this.gateway.charge(amount);
    this.audit.record(`charged:${this.dbUrl}:${receipt}`);
    return receipt;
  }
}

const OrderModule = defineModule({
  name: "OrderModule",
  imports: [RealDbModule],
  providers: [
    OrderService,
    {
      provide: PAYMENT_GATEWAY,
      useValue: { charge: async () => "live_rcpt" },
    },
    // AUDIT_LOG is intentionally omitted so .useAutoMocker() supplies it automatically
  ],
  exports: [OrderService],
});

test("overrides provider, replaces module, and auto-mocks missing dependency", async () => {
  // createSpy() tracks calls / callCount / lastArgs with zero runner coupling
  const chargeSpy = createSpy().mockResolvedValue("mock_rcpt");

  await using app = await Test.createTestingModule(OrderModule)
    .overrideModule(RealDbModule)
    .useModule(FakeDbModule)
    .overrideProvider(PAYMENT_GATEWAY)
    .useValue({ charge: chargeSpy })
    // Unregistered AUDIT_LOG resolves to a Proxy Mock with cached spy methods
    .useAutoMocker()
    .compile();

  const orders = app.get(OrderService);
  expect(await orders.place(500)).toBe("mock_rcpt");
  expect(chargeSpy.callCount).toBe(1);
  expect(chargeSpy.lastArgs).toEqual([500]);

  const auditMock = app.get(AUDIT_LOG) as unknown as { record: SpyFn };
  expect(auditMock.record.lastArgs).toEqual(["charged:memory://test:mock_rcpt"]);
});

test("createTestApp offers a one-step shortcut", async () => {
  // createAutoMock() can also construct standalone partial mocks directly
  const gateway = createAutoMock<{ charge(amount: number): Promise<string> }>({
    charge: createSpy().mockResolvedValue("quick_rcpt"),
  });

  await using app = await createTestApp(OrderModule, {
    moduleOverrides: [{ target: RealDbModule, replacement: FakeDbModule }],
    overrides: [{ provide: PAYMENT_GATEWAY, useValue: gateway }],
    mocker: () => createAutoMock(),
  });

  expect(await app.get(OrderService).place(100)).toBe("quick_rcpt");
});
```

:::tip `createAutoMock()` Masks Reserved & Lifecycle Properties

`createAutoMock()` returns `undefined` for symbols and reserved keys (`then`, `catch`, `finally`, `onModuleInit`, `onApplicationBootstrap`, `onApplicationReady`, `onApplicationShutdown`, `onModuleDestroy`, `dispose`, `toJSON`, `valueOf`) so auto-mocks are never mistaken for thenables or lifecycle targets.

:::

## 2. Zero-Port HTTP / Cookie Testing & Ephemeral Live Servers

### Zero-Port Chainable Client: `request(app)` and `request.agent(app)`

`request(app)` delegates directly to `app.inject()` (`HttpServer.fetch()`) with **zero bound TCP ports**. `request.agent(app)` layers a persistent `CookieJar` (parsing `Set-Cookie` and honoring `Max-Age <= 0` / expired `Expires`) plus default headers:

```ts
import { expect, test } from "bun:test";
import { Controller, Get, Post, json, type HttpContext } from "@sunxjs/http";
import { Test, request } from "@sunxjs/testing";

@Controller("/auth")
class AuthController {
  @Post("/login")
  login() {
    const headers = new Headers();
    headers.append("set-cookie", "sid=sess_01; Path=/; HttpOnly");
    return json({ ok: true }, { status: 200, headers });
  }

  @Get("/whoami")
  whoami(ctx: HttpContext) {
    return {
      cookie: ctx.headers.get("cookie") ?? "",
      auth: ctx.headers.get("authorization") ?? "",
    };
  }
}

test("tests HTTP routes and persistent session cookies with zero open ports", async () => {
  // Inline controllers auto-wire HttpModule.forRoot() and register TEST_CLOCK
  await using app = await Test.createTestingModule({
    prefix: "/api",
    controllers: [AuthController],
  }).compile();

  // Persistent agent stores Set-Cookie and attaches default Authorization headers
  const agent = request.agent(app).bearer("tok_demo");
  await agent.post("/api/auth/login").expectStatus(200).expectCookie("sid", "sess_01");

  const res = await agent
    .get("/api/auth/whoami")
    .expect(200)
    .expectHeader("content-type", /application\/json/);

  expect(res.json()).toEqual({ cookie: "sid=sess_01", auth: "Bearer tok_demo" });
});
```

### Ephemeral TCP / WebSocket Server: `createTestServer(app)` / `app.listen(0)`

When testing real sockets, WebSocket handshakes, or SSE transport, call `createTestServer(app)` or `app.listen(0)` to bind an ephemeral port (`127.0.0.1:0`):

```ts
import { test } from "bun:test";
import { Test, createTestServer } from "@sunxjs/testing";
import { AppModule } from "./app.module.ts";

test("runs real TCP and WebSocket traffic on an ephemeral port", async () => {
  await using app = await Test.createTestingModule(AppModule).compile();

  // Equivalent to await app.listen(0); automatically closed on scope exit or app.close()
  await using server = await createTestServer(app);

  // Exposes port, url, httpUrl(path?), wsUrl(path?), request(), and agent()
  await server.request().get("/health").expectStatus(200);
  const ws = new WebSocket(server.wsUrl("/ws"));
  // ... run WebSocket assertions
  ws.close();
});
```

## 3. Deterministic Virtual Time (`createTestClock()` / `TEST_CLOCK`)

Real `setTimeout` calls make test suites slow and flaky. `@sunxjs/testing` ships a unified `TestClock` (DI token `TEST_CLOCK`, also exposed at `app.clock`) that satisfies three contracts at once:

- Callable `clock()`: compatible with `@sunxjs/cache` `MemoryStore({ clock })`.
- `clock.now()`: compatible with `@sunxjs/auth`, `@sunxjs/idempotency`, and `@sunxjs/resilience`.
- `clock.now()` / `clock.monotonicNow()` / `clock.setTimeout()` / `clock.clearTimeout()`: compatible with `@sunxjs/queue` `QueueClock`.

| Method | Description |
|---|---|
| `advance(ms)` | Moves virtual time forward by `ms`, executing due timers in order |
| `set(time)` | Sets wall-clock time (`number \| Date`); advances monotonic clock and fires due timers when moving forward |
| `runNextTimer()` | Fires only the earliest pending timer; returns `false` when none are queued |
| `runAllTimers(maxIterations?)` | Fires all pending timers (defaults to `10_000` max iterations to catch infinite loops) |
| `pendingTimers()` | Returns the number of scheduled timers still pending |
| `reset(initialTime?)` | Resets the clock and clears all pending timers |

```ts
import { expect, test } from "bun:test";
import { createTestClock, TEST_CLOCK, Test, type TestClock } from "@sunxjs/testing";
import { Injectable } from "@sunxjs/core";

@Injectable(TEST_CLOCK)
class TokenService {
  constructor(private readonly clock: TestClock) {}

  issue(ttlMs: number) {
    return { expiresAt: this.clock.now() + ttlMs };
  }

  isExpired(expiresAt: number) {
    return this.clock.now() >= expiresAt;
  }
}

test("advances virtual time deterministically in 0ms", async () => {
  // Pin the initial timestamp so results are identical across machines and time zones
  const clock = createTestClock(new Date("2026-01-01T00:00:00Z"));

  await using app = await Test.createTestingModule({
    providers: [TokenService, { provide: TEST_CLOCK, useValue: clock }],
  })
    .useClock(clock)
    .compile();

  const tokens = app.get(TokenService);
  const token = tokens.issue(60_000);
  expect(tokens.isExpired(token.expiresAt)).toBe(false);

  // Jump 60s instantly with zero real sleep
  app.clock.advance(60_000);
  expect(tokens.isExpired(token.expiresAt)).toBe(true);
});
```

:::info Inline Metadata vs Existing Modules for `TEST_CLOCK`

Inline `TestingModuleMetadata` (with `controllers`, `gateways`, `middleware`, etc.) auto-registers `{ provide: TEST_CLOCK, useValue: clock }`. When passing an existing `@Module` class or `defineModule()` object, explicitly register `TEST_CLOCK` in that module or via `overrideProvider(TEST_CLOCK)`.

:::

## 4. Event Assertions (`app.eventsRecorder`)

`TestingApp` automatically wraps `app.events` with `createEventRecorder()` and exposes it as `app.eventsRecorder`, letting you assert event counts, match payloads, or await async events without manual listener plumbing:

```ts
import { expect, test } from "bun:test";
import { defineModule, EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { Test } from "@sunxjs/testing";

interface AppEvents {
  "user.registered": { id: string; email: string };
  "user.deleted": { id: string };
}

@Injectable(EVENT_BUS)
class RegistrationService {
  constructor(private readonly events: EventBus<AppEvents>) {}

  register(id: string, email: string) {
    this.events.emit("user.registered", { id, email });
  }
}

const RegistrationModule = defineModule({
  name: "RegistrationModule",
  providers: [RegistrationService],
  exports: [RegistrationService],
});

test("records and asserts EventBus emissions", async () => {
  await using app = await Test.createTestingModule(RegistrationModule).compile<any, AppEvents>();

  app.get(RegistrationService).register("u_1", "alice@example.com");

  // Assert emission count and payload predicate
  app.eventsRecorder.expectEmitted("user.registered", 1);
  app.eventsRecorder.expectEmitted("user.registered", (p) => p.email === "alice@example.com");
  app.eventsRecorder.expectNotEmitted("user.deleted");

  // For async flows, await future or already-recorded events with waitFor()
  const latest = await app.eventsRecorder.waitFor("user.registered", {
    timeoutMs: 1_000,
    predicate: (p) => p.id === "u_1",
  });
  expect(latest.email).toBe("alice@example.com");
});
```

## Next Steps

- See the full infrastructure in-memory test-double matrix and custom driver `/testing` contract suites: [Testing & Contract Verification](/en/reference/testing)
- Assert module architecture boundaries in CI with `app.graph()`: [Diagnostics & errors](/en/guide/core/diagnostics)
