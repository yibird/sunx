import { defineModule } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  defineRouteSchemas,
  Get,
  HttpFactory,
  HttpModule,
  Post,
  type RouteContext,
} from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { securityHeaders } from "@sunxjs/http-helmet";
import {
  createStructuredLogger,
  generateTraceId,
  jsonFormat,
  LoggerModule,
  parseTraceparent,
  prettyFormat,
  runWithLogContext,
  type LogTransport,
} from "../index.ts";
import { httpLogging } from "../src/http/index.ts";

class NullSinkTransport implements LogTransport {
  readonly name = "null-sink";
  last = "";
  write(formatted: string): void {
    this.last = formatted;
  }
}

const SYNC_ITERS = Number(Bun.env.BENCH_SYNC_ITERATIONS ?? 50_000);
const ASYNC_ITERS = Number(Bun.env.BENCH_ASYNC_ITERATIONS ?? 5_000);
const ROUNDS = Number(Bun.env.BENCH_ROUNDS ?? 5);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function heapKiB(): number {
  return process.memoryUsage().heapUsed / 1024;
}

interface BenchDef {
  readonly name: string;
  readonly kind: "sync" | "async";
  readonly runSync?: (iters: number) => void;
  readonly runAsync?: (iters: number) => Promise<void>;
}

async function evaluateAll(defs: readonly BenchDef[]) {
  // Phase 1: Timing rounds without Bun.gc(true) jettisoning JSC DFG/FTL JIT caches mid-suite
  const out: Array<{ name: string; medianNs: number; heapKiB: number }> = [];
  for (const def of defs) {
    const samples: number[] = [];
    if (def.kind === "sync") {
      const fn = def.runSync!;
      fn(5_000);
      for (let r = 0; r < ROUNDS; r++) {
        const t0 = Bun.nanoseconds();
        fn(SYNC_ITERS);
        samples.push((Bun.nanoseconds() - t0) / SYNC_ITERS);
      }
    } else {
      const fn = def.runAsync!;
      await fn(1_000);
      for (let r = 0; r < ROUNDS; r++) {
        const t0 = Bun.nanoseconds();
        await fn(ASYNC_ITERS);
        samples.push((Bun.nanoseconds() - t0) / ASYNC_ITERS);
      }
    }
    out.push({ name: def.name, medianNs: median(samples), heapKiB: 0 });
  }

  // Phase 2: Retained heap verification after full GC before/after 2,000 ops
  for (let i = 0; i < defs.length; i++) {
    const def = defs[i]!;
    Bun.gc(true);
    const h0 = heapKiB();
    if (def.kind === "sync") def.runSync!(2_000);
    else await def.runAsync!(2_000);
    Bun.gc(true);
    out[i]!.heapKiB = Math.max(0, heapKiB() - h0);
  }
  return out;
}

async function main() {
  const sink = new NullSinkTransport();
  const logger = createStructuredLogger({
    level: "info",
    format: jsonFormat(),
    transports: [sink],
  });
  const child = logger.child({ service: "orders", package: "orders" });
  const tplFlat3 = child.template("info", "order paid", [
    ["orderId", "string"],
    ["amount", "number"],
    ["ok", "boolean"],
  ] as const);
  const tplNested = child.template("info", "auth check", [
    ["password", "string"],
    ["meta", "unknown"],
  ] as const);
  const prettySink = new NullSinkTransport();
  const prettyLogger = createStructuredLogger({
    level: "info",
    format: prettyFormat({ colors: false }),
    transports: [prettySink],
  });

  const orderSchema = defineRouteSchemas({
    path: "/orders/:id",
    params: createSchemaAdapter<{ id: number }>((raw) => ({
      value: { id: Number((raw as { id: string }).id) },
    })),
    query: createSchemaAdapter<{ page: number }>((raw) => ({
      value: { page: Number((raw as { page?: string }).page ?? "1") },
    })),
  });

  const createSchema = defineRouteSchemas({
    path: "/orders/:id",
    params: orderSchema.params,
    query: orderSchema.query,
    body: createSchemaAdapter<{ amount: number }>((raw) => ({
      value: { amount: Number((raw as { amount: number }).amount) },
    })),
  });

  @Controller("/api")
  class OrdersController {
    @Get("/ping")
    ping() {
      return { ok: true };
    }

    @Get(orderSchema)
    read(ctx: RouteContext<typeof orderSchema>) {
      return { id: ctx.params.id, page: ctx.query.page };
    }

    @Post(createSchema)
    create(ctx: RouteContext<typeof createSchema>) {
      return { id: ctx.params.id, page: ctx.query.page, amount: ctx.body.amount };
    }
  }

  const infoApp = await HttpFactory.create(
    defineModule({
      imports: [
        LoggerModule.forRoot({ level: "info", transports: [sink] }),
        HttpModule.forRoot({
          controllers: [OrdersController],
          middleware: [cors(), securityHeaders(), httpLogging()],
        }),
      ],
      providers: [OrdersController],
    }),
    { autoBootstrap: true },
  );

  const silentSink = new NullSinkTransport();
  const silentApp = await HttpFactory.create(
    defineModule({
      imports: [
        LoggerModule.forRoot({ level: "silent", transports: [silentSink] }),
        HttpModule.forRoot({
          controllers: [OrdersController],
          middleware: [cors(), securityHeaders(), httpLogging()],
        }),
      ],
      providers: [OrdersController],
    }),
    { autoBootstrap: true },
  );

  const zeroArgApp = await HttpFactory.create(
    defineModule({
      imports: [
        LoggerModule.forRoot({ level: "silent", transports: [silentSink] }),
        HttpModule.forRoot({
          controllers: [OrdersController],
          middleware: [httpLogging()],
        }),
      ],
      providers: [OrdersController],
    }),
    { autoBootstrap: true },
  );

  const traceHeader = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const debugCtx = { a: 1 };
  let sinkGuard = 0;
  const defs: BenchDef[] = [
    {
      name: "logger.debug (disabled gate)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) logger.debug("ignored", debugCtx);
      },
    },
    {
      name: "logger.info (no ctx)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) logger.info("server ready");
      },
    },
    {
      name: "child.info (static ctx only)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) child.info("heartbeat");
      },
    },
    {
      name: "child.info (flat ctx 3 keys)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          child.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
        }
      },
    },
    {
      name: "child.template (flat 3 keys)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          tplFlat3("ord_123", 99, true);
        }
      },
    },
    {
      name: "child.info + ALS trace + 3 keys",
      kind: "sync",
      runSync: (n) =>
        runWithLogContext(
          {
            requestId: "req_123",
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
          },
          () => {
            for (let i = 0; i < n; i++) {
              child.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
            }
          },
        ),
    },
    {
      name: "child.template + ALS trace + 3 keys",
      kind: "sync",
      runSync: (n) =>
        runWithLogContext(
          {
            requestId: "req_123",
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
          },
          () => {
            for (let i = 0; i < n; i++) {
              tplFlat3("ord_123", 99, true);
            }
          },
        ),
    },
    {
      name: "child.info (masked secret + nested)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          child.info("auth check", { password: "secret", meta: { userId: "u_1", retries: 2 } });
        }
      },
    },
    {
      name: "child.template (masked secret + nested)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          tplNested("secret", { userId: "u_1", retries: 2 });
        }
      },
    },
    {
      name: "prettyFormat info (3 keys)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          prettyLogger.info("order paid", { orderId: "ord_123", amount: 99, ok: true });
        }
      },
    },
    {
      name: "parseTraceparent (valid)",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          if (parseTraceparent(traceHeader)) sinkGuard++;
        }
      },
    },
    {
      name: "generateTraceId()",
      kind: "sync",
      runSync: (n) => {
        for (let i = 0; i < n; i++) {
          sinkGuard += generateTraceId().length;
        }
      },
    },
    {
      name: "http cors+secHeaders+httpLogging(info)",
      kind: "async",
      runAsync: async (n) => {
        for (let i = 0; i < n; i++) await infoApp.inject(new Request("http://localhost/api/ping"));
      },
    },
    {
      name: "http cors+secHeaders+httpLogging(silent)",
      kind: "async",
      runAsync: async (n) => {
        for (let i = 0; i < n; i++)
          await silentApp.inject(new Request("http://localhost/api/ping"));
      },
    },
    {
      name: "http schema(params+query)+cors+sec+log(info)",
      kind: "async",
      runAsync: async (n) => {
        for (let i = 0; i < n; i++) {
          await infoApp.inject(new Request("http://localhost/api/orders/42?page=3"));
        }
      },
    },
    {
      name: "http schema(params+query+jsonBody)+log(sil)",
      kind: "async",
      runAsync: async (n) => {
        for (let i = 0; i < n; i++) {
          await silentApp.inject(
            new Request("http://localhost/api/orders/42?page=3", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: '{"amount":128}',
            }),
          );
        }
      },
    },
    {
      name: "http zero-arg httpLogging() (moduleRef)",
      kind: "async",
      runAsync: async (n) => {
        for (let i = 0; i < n; i++)
          await zeroArgApp.inject(new Request("http://localhost/api/ping"));
      },
    },
  ];

  const rows = await evaluateAll(defs);

  await infoApp.close();
  await silentApp.close();
  await zeroArgApp.close();
  if (sinkGuard === -1) console.log(sink.last);

  console.log(
    `logger + http bench | Bun ${Bun.version} | ${SYNC_ITERS} sync / ${ASYNC_ITERS} http ops × ${ROUNDS} rounds`,
  );
  console.log(
    "workload".padEnd(44),
    "median ns/op".padStart(14),
    "ops/sec".padStart(14),
    "retained KiB".padStart(14),
  );
  for (const row of rows) {
    const opsPerSec = 1e9 / row.medianNs;
    const opsLabel =
      opsPerSec >= 1e6
        ? `${(opsPerSec / 1e6).toFixed(2)} M/s`
        : `${(opsPerSec / 1e3).toFixed(1)} k/s`;
    console.log(
      row.name.padEnd(44),
      row.medianNs.toFixed(1).padStart(14),
      opsLabel.padStart(14),
      row.heapKiB.toFixed(0).padStart(14),
    );
  }
}

await main();
