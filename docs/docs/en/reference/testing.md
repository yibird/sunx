# Testing & Contract Suites

Sunx treats **zero-port, zero-external-dependency, millisecond deterministic testing** as a first-class design requirement. Use the zero-third-party-runtime-dependency `@sunxjs/testing` harness for module overrides, auto-mocking, fluent HTTP/cookie assertions, event recording, and virtual clock control — and pair it with each package's built-in `/testing` contract suites when verifying custom drivers.

## 1. Application Testing with `@sunxjs/testing` (Recommended)

`@sunxjs/testing` is Sunx's first-party testing harness with **zero third-party runtime dependencies** (`@sunxjs/core` runtime dependency, `@sunxjs/http` optional `peerDependencies`). It complements the per-package `@sunxjs/*/testing` driver contract suites by covering unit and integration testing across applications:

- **`Test.createTestingModule()` / `createTestApp()`**: accepts either an existing `@Module` / `defineModule` / `DynamicModule` (kept unwrapped so `app.get(RootPrivateProvider)` matches `createApp(Root)`) or inline `{ controllers, providers, gateways, middleware, prefix, http }` metadata (auto-wires `@sunxjs/http` and registers `TEST_CLOCK`).
- **Compile-time overrides & auto-mocking**: fluent `.overrideProvider(token)` (`useValue` / `useClass` / `useFactory` / `useAlias`), `.overrideModule(Target).useModule(Fake)`, `.useMocker(fn)`, and `.useAutoMocker(custom?)` (built on `createSpy()` / `createAutoMock()`, keeping `then` and lifecycle hooks `undefined`).
- **Zero-port fluent HTTP client & stateful agent**: `request(app)` and cookie-persisting `request.agent(app)` with `.get()/.post()/.query()/.set()/.bearer()/.basicAuth()/.cookie()/.send()/.graphql()/.remoteAddress()` and `.expect()/.expectStatus()/.expectHeader()/.expectJson()/.expectText()/.expectCookie()`.
- **Ephemeral live test server**: `createTestServer(app)` or `app.listen(0)` binds `127.0.0.1:0` and exposes `port`, `url`, `httpUrl()`, `wsUrl()`, `request()`, and `agent()` for real TCP / WebSocket / SSE handshakes with `await using` cleanup.
- **Event recorder & unified virtual clock**: `app.eventsRecorder` (`createEventRecorder()`) provides `expectEmitted()` / `expectNotEmitted()` / `waitFor()`; `app.clock` / `TEST_CLOCK` (`createTestClock()`) simultaneously satisfies `() => number` (`@sunxjs/cache`), `{ now(): number }` (`@sunxjs/auth` / `idempotency` / `resilience`), and `QueueClock` (`@sunxjs/queue`).

### Example A: Inline Module, Provider Override & Zero-Port HTTP / Cookie Assertions

```ts
import { describe, expect, test } from "bun:test";
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, json, type HttpContext } from "@sunxjs/http";
import { Test, request } from "@sunxjs/testing";

@Injectable()
class UsersService {
  findAll() {
    return [{ id: "u_real", name: "Alice" }];
  }
}

@Injectable(UsersService)
@Controller("/users")
class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get("/")
  list() {
    return this.users.findAll();
  }

  @Post("/login")
  login() {
    // Emit a session cookie to demonstrate automatic CookieJar persistence in request.agent()
    const headers = new Headers();
    headers.append("set-cookie", "sid=test_sid; Path=/; HttpOnly");
    return json({ ok: true }, { status: 200, headers });
  }

  @Get("/me")
  me(ctx: HttpContext) {
    return {
      cookie: ctx.headers.get("cookie") ?? "",
      auth: ctx.headers.get("authorization") ?? "",
    };
  }
}

describe("Users API", () => {
  test("overrides service and asserts HTTP & session cookies without opening a port", async () => {
    // Inline controllers auto-wire @sunxjs/http and TEST_CLOCK; `await using` disposes cleanly
    await using app = await Test.createTestingModule({
      prefix: "/api",
      controllers: [UsersController],
      providers: [UsersService],
    })
      .overrideProvider(UsersService)
      .useValue({ findAll: () => [{ id: "u_mock", name: "Bob" }] })
      .compile();

    // 1. Zero-port fluent request and deep JSON assertion
    await request(app)
      .get("/api/users")
      .expect(200, [{ id: "u_mock", name: "Bob" }])
      .expectHeader("content-type", /application\/json/);

    // 2. Stateful agent persists Set-Cookie and forwards default Authorization header
    const agent = request.agent(app).bearer("tok_demo");
    await agent.post("/api/users/login").expectStatus(200).expectCookie("sid", "test_sid");

    const me = await agent.get("/api/users/me").expect(200);
    expect(me.json()).toEqual({ cookie: "sid=test_sid", auth: "Bearer tok_demo" });
  });
});
```

### Example B: Module Override, Auto-Mocker, Events Recorder, Virtual Clock & Ephemeral Server

```ts
import { expect, test } from "bun:test";
import { createToken, defineModule, EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import {
  Test,
  createTestApp,
  createTestClock,
  createTestServer,
  type SpyFn,
} from "@sunxjs/testing";

const DB = createToken<string>("DB");
const AUDIT = createToken<{ record(action: string): void }>("AUDIT");

const RealDbModule = defineModule({
  name: "RealDb",
  providers: [{ provide: DB, useValue: "postgres://prod" }],
  exports: [DB],
});
const FakeDbModule = defineModule({
  name: "FakeDb",
  providers: [{ provide: DB, useValue: "memory://test" }],
  exports: [DB],
});

@Injectable(DB, AUDIT, EVENT_BUS)
@Controller("/orders")
class OrdersController {
  constructor(
    private readonly db: string,
    private readonly audit: { record(action: string): void },
    private readonly events: EventBus<{ "order.created": { db: string } }>,
  ) {}

  @Get("/create")
  create() {
    this.audit.record("order.created");
    this.events.emit("order.created", { db: this.db });
    return { db: this.db };
  }
}

test("combines overrideModule, auto-mocker, eventsRecorder, TestClock, and TestServer", async () => {
  const clock = createTestClock(1_800_000_000_000);

  await using app = await Test.createTestingModule({
    imports: [RealDbModule],
    controllers: [OrdersController],
  })
    // Swap the entire imported module graph with a fake implementation
    .overrideModule(RealDbModule)
    .useModule(FakeDbModule)
    // Auto-mock unregistered non-optional tokens (AUDIT) with spy proxies
    .useAutoMocker()
    // Provide a deterministic clock accessible via app.clock or TEST_CLOCK
    .useClock(clock)
    .compile();

  // Bind an ephemeral OS port (127.0.0.1:0) for real HTTP/WebSocket/SSE tests
  await using server = await createTestServer(app);
  await server.request().get("/orders/create").expect(200, { db: "memory://test" });

  // Verify auto-mocked spy calls and recorded domain events
  const audit = app.get(AUDIT);
  expect((audit.record as unknown as SpyFn).lastArgs).toEqual(["order.created"]);
  app.eventsRecorder.expectEmitted("order.created", (p) => p.db === "memory://test");

  // Advance virtual time deterministically in 0ms
  clock.advance(5_000);
  expect(clock.now()).toBe(1_800_000_005_000);

  // Or construct a test app in a single call with createTestApp()
  await using quick = await createTestApp(RealDbModule, {
    overrides: [{ provide: DB, useValue: "memory://quick" }],
  });
  expect(quick.get(DB)).toBe("memory://quick");
});
```

:::tip `request(app).graphql()` and `app.listen(0)`

- `request(app).graphql(query, variables?, operationName?, path?)` sends a POST JSON payload to `/graphql` by default for fluent GraphQL assertions.
- `app.listen(0)` mirrors `createTestServer(app)` and tracks the listener on `TestingApp` so `app.close()` / `await using` tears it down automatically.

:::

## 2. Unit Testing DI Modules with `overrides`

`createApp(root, { overrides })` replaces any registered provider **solely for the current application instance** without altering production module definitions:

- Each `createApp()` builds an isolated container — concurrent tests never share singletons or overrides.
- `overrides` are validated strictly during `app.init()`: overriding an unknown token or duplicating an override throws immediately, preventing stale mocks after refactors.
- To inspect or test a module-private provider, resolve it through `app.module(FeatureModule).get(PrivateToken)`.

```ts
import { describe, expect, test } from "bun:test";
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";

interface PaymentGateway {
  charge(amountCents: number): Promise<{ readonly receiptId: string }>;
}

const PAYMENT_GATEWAY = createToken<PaymentGateway>("PAYMENT_GATEWAY");

@Injectable(PAYMENT_GATEWAY)
class CheckoutService {
  constructor(private readonly gateway: PaymentGateway) {}

  async checkout(amountCents: number) {
    const res = await this.gateway.charge(amountCents);
    return { paid: true, receiptId: res.receiptId };
  }
}

const BillingModule = defineModule({
  name: "BillingModule",
  providers: [
    {
      provide: PAYMENT_GATEWAY,
      useValue: {
        async charge() {
          throw new Error("Real gateway must not be called in unit tests");
        },
      },
    },
    CheckoutService,
  ],
  exports: [CheckoutService],
});

describe("CheckoutService", () => {
  test("swaps external gateway via ApplicationOptions.overrides", async () => {
    const charges: number[] = [];

    // Standard `await using` disposes the app automatically (equivalent to try/finally app.close())
    await using app = createApp(BillingModule, {
      overrides: [
        {
          provide: PAYMENT_GATEWAY,
          useValue: {
            async charge(amountCents: number) {
              charges.push(amountCents);
              return { receiptId: "rcpt_test_001" };
            },
          },
        },
      ],
    });

    await app.init();
    const service = app.get(CheckoutService);
    const result = await service.checkout(4990);

    expect(result).toEqual({ paid: true, receiptId: "rcpt_test_001" });
    expect(charges).toEqual([4990]);
  });
});
```

## 3. Zero-Port HTTP API Integration Testing

`HttpApp.inject()` (which delegates to `HttpServer.fetch()`) compiles routes lazily on first call and dispatches requests **without binding a TCP port** — exercising the full global prefix, middleware stack, Standard Schema validation, `CookieJar`, `ctx.ip` resolution, and `ErrorFilter`:

```ts
import { describe, expect, test } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post, type Input } from "@sunxjs/http";
import { z } from "zod";

const createOrderSchema = {
  body: z.object({ sku: z.string().min(1), qty: z.number().int().positive() }),
} as const;

@Injectable()
@Controller("/orders")
class OrdersController {
  @Post("/", createOrderSchema)
  create(input: Input<typeof createOrderSchema>) {
    return { id: "ord_1", sku: input.body.sku, qty: input.body.qty };
  }

  @Get("/whoami")
  whoami(input: Input) {
    return { ip: input.ip ?? "unknown", tag: input.query.get("tag") };
  }
}

describe("Orders API", () => {
  test("validates body, routes prefix, and resolves trusted proxy IP without opening a port", async () => {
    const orders = defineModule({ name: "Orders", providers: [OrdersController] });
    const root = defineModule({
      name: "Root",
      imports: [
        orders,
        HttpModule.forRoot({
          prefix: "/api/v1",
          server: { trustedProxies: 1 },
        }),
      ],
    });

    await using app = await HttpFactory.create(root);

    // 1. Valid POST request (`json` auto-serializes and sets content-type)
    const created = await app.inject({
      method: "POST",
      path: "/api/v1/orders",
      json: { sku: "SUNX-PRO", qty: 2 },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: "ord_1", sku: "SUNX-PRO", qty: 2 });

    // 2. Invalid payload returns Standard Schema 400 validation error
    const invalid = await app.inject({
      method: "POST",
      path: "/api/v1/orders",
      json: { sku: "", qty: -1 },
    });
    expect(invalid.status).toBe(400);

    // 3. Simulate query params, forwarded headers, and peer remoteAddress
    const whoami = await app.inject({
      method: "GET",
      path: "/api/v1/orders/whoami",
      query: { tag: "canary" },
      headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
      remoteAddress: "10.0.0.1",
    });
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toEqual({ ip: "203.0.113.9", tag: "canary" });
  });
});
```

:::tip `app.inject()` vs. `server.fetch()`

`app.inject(input)` is a convenience alias for `app.server.fetch(input)`. Both accept a path string (`app.inject("/health")`), a standard `Request`, or `InjectRequestOptions` (`method`, `path`/`url`, `query`, `headers`, `json`/`body`, `remoteAddress`, `signal`). When you specifically need real TCP or WebSocket handshakes, call `const server = await app.listen(0)` to bind an ephemeral OS port.

:::

## 4. Structured Log Assertions

`createTestLogger()` from `@sunxjs/logger/testing` pairs a `level: "debug"` structured logger using `jsonFormat()` with an in-memory `MemoryTransport`, enabling zero-I/O assertions on `event`, `package`, `traceId`, `error`, and redaction rules:

```ts
import { expect, test } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";
import { httpLogging } from "@sunxjs/logger/http";
import { createTestLogger } from "@sunxjs/logger/testing";

@Injectable()
@Controller("/ping")
class PingController {
  @Get("/")
  ping() {
    return { ok: true };
  }
}

test("captures structured HTTP logs and verifies trace correlation", async () => {
  const { logger, memory } = createTestLogger({
    base: { service: "ping-api" },
    mask: { fields: ["secretToken"] },
  });

  const root = defineModule({
    imports: [
      defineModule({ providers: [PingController] }),
      HttpModule.forRoot({ middleware: [httpLogging(logger)] }),
    ],
  });

  await using app = await HttpFactory.create(root, { logger });
  const res = await app.inject({
    path: "/ping",
    headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
  });
  expect(res.status).toBe(200);

  // Query captured logs by stable event name or severity level
  const completed = memory.findByEvent("http.request.completed");
  expect(completed).toHaveLength(1);
  expect(completed[0]!.entry.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  expect(completed[0]!.entry.context.status).toBe(200);
  expect(memory.findByLevel("error")).toHaveLength(0);

  // Assert redaction behavior
  logger.info("auth check", { event: "auth.checked", secretToken: "sk_live_123" });
  const authLog = memory.findByEvent("auth.checked")[0]!;
  expect(authLog.entry.context.secretToken).toBe("[REDACTED]");

  memory.clear();
});
```

`MemoryTransport` also exposes `records` (`{ entry, formatted }`), `entries`, `lines`, `size`, and an optional bounded ring buffer (`maxEntries`).

## 5. Full-Stack In-Memory Test Doubles

Every infrastructure package ships a zero-dependency in-memory implementation with deterministic inspection helpers and/or injectable virtual clocks, so you can exercise end-to-end workflows without running Redis, S3, SMTP, or RabbitMQ:

| Package | In-Memory Double | Key Testing & Inspection Capabilities |
|---|---|---|
| `@sunxjs/cache` | `MemoryStore` | Injectable monotonic `clock` for 0ms TTL expiration tests, `maxEntries` eviction testing, `size` / `evictions` / `expirations` counters |
| `@sunxjs/storage` | `MemoryStorageDriver` | Zero disk I/O, `maxBytes` / `maxObjects` quota checks, optional `presign` callback, `size` / `objectCount` / `usedBytes` getters |
| `@sunxjs/queue` | `MemoryQueueDriver` | Injectable virtual `clock` for 0ms deterministic delay & retry advancement; full priority, dedup, DLQ, `getJob`, and `getStats` support |
| `@sunxjs/email` | `MemoryEmailTransport` | Immutable sent snapshots via `outbox`, `size`, `last()`, `findByRecipient(addr)`, `clear()`; retains `outbox` after `close()` for teardown assertions |
| `@sunxjs/idempotency` | `MemoryIdempotencyStore` & `createFakeRedisClient()` (`/testing`) | `MemoryIdempotencyStore` supports virtual `clock` and `size`; `createFakeRedisClient()` emulates Bun/ioredis clients, `PX` TTLs, all 4 Lua scripts, and `failNext(err)` fault injection |
| `@sunxjs/resilience` | `MemoryRateLimitStore` | Injectable `clock` for sliding-window & token-bucket recovery tests, plus `size`, `reset(key)`, and `clear()` |
| `@sunxjs/logger` | `MemoryTransport` & `createTestLogger()` (`/testing`) | Zero-I/O capture of structured `LogEntry` and formatted output lines with `findByEvent()`, `findByLevel()`, and `clear()` |

## 6. Reusable `/testing` Contract Suites

When implementing a custom adapter (such as a Redis cache store, GCS/OSS storage driver, custom queue backend, email provider, or distributed rate-limit store), run the corresponding `/testing` contract suite to verify all edge cases and error semantics automatically.

### Contract Suite Reference

| Import Path | Exported Function | Invocation Style | Verified Contract |
|---|---|---|---|
| `@sunxjs/logger/testing` | `verifyLogTransportContract(name, createFixture)` | Registers `bun:test` `describe/it` blocks | Multi-level structured writes, `flush()` delivery, `error` serialization, idempotent `close()` |
| `@sunxjs/cache/testing` | `verifyCacheStoreContract(store, opts?)` | Framework-agnostic `async` helper (`await` inside `test()`) | Missing-key semantics, CRUD, TTL expiry, `delByPattern`, optional `keys()` and `close()` |
| `@sunxjs/cache/testing` | `verifyCacheNotifierContract(notifier, opts?)` | Framework-agnostic `async` helper | `subscribe`, `publish`, `unsubscribe`, optional `onReconnect` and `close()` |
| `@sunxjs/storage/testing` | `verifyStorageDriverContract(driver, opts?)` | Framework-agnostic `async` helper | Missing semantics, text/binary/JSON/stream/0-byte `put`, Range reads, native `copy`, prefix/delimiter/cursor `list`, `deleteMany`, optional `presign` and `close()` |
| `@sunxjs/queue/testing` | `verifyQueueDriverContract(driver, opts?)` | Framework-agnostic `async` helper | Enqueue/consume/ack, retry/nack, capability-driven verification of delay/priority/dedup/job lookup/DLQ replay & purge/stats, optional `advanceClock` |
| `@sunxjs/email/testing` | `verifyEmailTransportContract(transport, opts?)` | Framework-agnostic `async` helper | Single send (text/html/headers/tags/idempotencyKey), multi-recipient (to/cc/bcc/replyTo), text & inline `cid` attachments, optional `sendBatch`, `verify`, idempotent `close()` |
| `@sunxjs/idempotency/testing` | `verifyIdempotencyStoreContract({ name, createStore, verifyClose? })` | Registers `bun:test` `describe/it` blocks | Atomic `acquire`, `lockToken` fencing (`extend`/`release`/`complete`), virtual-clock TTL expiry, `delete`, post-close `IdempotencyClosedError` |
| `@sunxjs/resilience/testing` | `verifyRateLimitStoreContract(name, factory)` | Registers `bun:test` `describe/it` blocks | Sliding-window & token-bucket algorithms, key isolation, `cost > 1`, virtual-clock refill, `reset()`, idempotent `close()` |
| `@sunxjs/openapi/testing` | `verifyDocsRendererContract(renderer, opts?)` | Framework-agnostic `async` helper | `page()` returns complete HTML, known assets return 200 `Response`, unknown assets return 404 `Response` (paired with `DOCS_CONTRACT_DOCUMENT`) |

### Usage Examples

**Pattern A: Framework-agnostic `async` helpers** (`cache`, `storage`, `queue`, `email`, `openapi`):

```ts
import { test } from "bun:test";
import { verifyStorageDriverContract } from "@sunxjs/storage/testing";
import { verifyCacheStoreContract } from "@sunxjs/cache/testing";
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";
import { verifyEmailTransportContract } from "@sunxjs/email/testing";
import { verifyDocsRendererContract } from "@sunxjs/openapi/testing";
import { MyOssStorageDriver } from "./oss-driver.ts";
import { MyRedisCacheStore } from "./redis-cache-store.ts";

test("MyOssStorageDriver conforms to StorageDriver contract", async () => {
  const driver = new MyOssStorageDriver({ bucket: "ci-test" });
  await verifyStorageDriverContract(driver, { presign: true, close: true });
});

test("MyRedisCacheStore conforms to CacheStore contract", async () => {
  const store = new MyRedisCacheStore({ url: "redis://127.0.0.1:6379" });
  // Use a larger ttlMs for networked stores to avoid jitter
  await verifyCacheStoreContract(store, { ttlMs: 120, close: true });
});
```

**Pattern B: Built-in `bun:test` suite registrars** (`logger`, `idempotency`, `resilience`):

```ts
import { verifyLogTransportContract } from "@sunxjs/logger/testing";
import { verifyIdempotencyStoreContract } from "@sunxjs/idempotency/testing";
import { verifyRateLimitStoreContract } from "@sunxjs/resilience/testing";
import { MyCustomIdempotencyStore } from "./my-idempotency-store.ts";
import { MyCustomRateLimitStore } from "./my-rate-limit-store.ts";

// Call at top level of a test file to register the full contract test suite
verifyIdempotencyStoreContract({
  name: "MyCustomIdempotencyStore",
  createStore: (clock) => new MyCustomIdempotencyStore({ clock }),
});

verifyRateLimitStoreContract("MyCustomRateLimitStore", (clock) => {
  const store = new MyCustomRateLimitStore({ clock });
  return {
    store,
    advance: () => {
      // The harness advances clock.now() automatically; sync any external clock here if needed
    },
  };
});

verifyLogTransportContract("MyCustomTransport", async () => {
  const lines: string[] = [];
  return {
    transport: {
      name: "custom",
      write(formatted) { lines.push(formatted); },
    },
    readLines: () => lines,
  };
});
```

## 7. Clean Bun Coverage with `@sunxjs/transform/preload`

When combining `bun test --coverage` with `@sunxjs/transform/preload`, there is an important subtlety that can artificially depress per-file **function coverage**:

:::warning Why coverage runs should omit `@sunxjs/transform/preload`

At module load time, `@sunxjs/transform` attaches a lazy dependency-metadata factory function (`Symbol.for("sunx:deps")`) to every top-level named class in transformed source files.

For utility classes, error classes, DTOs, or classes never instantiated as DI Class Providers, those injected metadata thunks are never invoked at runtime — yet Bun's per-file function coverage counts them as uncovered functions.

:::

### Recommended Script Split

Mirror Sunx's own package setup (such as `@sunxjs/http`) by keeping preload integration tests and coverage collection as separate scripts:

```json
{
  "scripts": {
    "test": "bun test --preload @sunxjs/transform/preload ./test",
    "test:coverage": "bun test --coverage ./test"
  }
}
```

Recommended testing hygiene:

1. **Unit & domain tests**: Declare dependencies via `@Injectable(...)`, `static inject = [...]`, or Factory Providers so your entire coverage suite runs cleanly under `bun test --coverage` without preload (Sunx enforces `>= 90%` line and function coverage per package with LCOV output in `coverage/lcov.info`).
2. **Zero-annotation / `Injected<typeof TOKEN>` integration tests**: Run under `bun test --preload @sunxjs/transform/preload` to verify real build/preload constructor inference.
3. **Avoid hard-wiring `[test] preload` in `bunfig.toml`**: If `[test] preload = ["@sunxjs/transform/preload"]` is set globally in `bunfig.toml`, `bun test --coverage` will inherit it automatically. Prefer passing `--preload` explicitly in `package.json` scripts or using a separate config file in CI for coverage runs.
