/**
 * 进程内请求分发微基准（统一 raw `Request` 口径，与 RESULTS.md 的组件级测量一致）。
 *
 * 运行：bun --preload @sunxjs/transform/preload ./bench/inproc.bench.ts
 *
 * 报告每个 workload 的 ns/op 与堆增量；交替多轮取中位数，避免只测一次受 JIT/GC 影响。
 * 只测量框架分发成本，不含 TCP/oha 负载生成器开销；端到端结论仍以 bench:http 为准。
 */
import { createApp, defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpModule,
  HttpServer,
  Post,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "../index.ts";

const headers = { "content-type": "application/json" };
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers });

@Controller("/")
class BenchController {
  @Get("/json")
  json() {
    return json({ ok: true });
  }

  @Get("/users/:id")
  user(ctx: HttpContext<{ id: string }>) {
    return json({ id: ctx.params.id });
  }

  @Post("/echo")
  async echo(ctx: HttpContext) {
    const body = (await ctx.request.json()) as { name: string };
    return json({ name: body.name });
  }
}

@Controller("/mw")
class MiddlewareController {
  @Get("/")
  index() {
    return json({ ok: true, mw: 3 });
  }
}

class Mw1 implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext) {
    const response = await next();
    response.headers.set("x-mw-1", "1");
    return response;
  }
}
class Mw2 implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext) {
    const response = await next();
    response.headers.set("x-mw-2", "1");
    return response;
  }
}
class Mw3 implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext) {
    const response = await next();
    response.headers.set("x-mw-3", "1");
    return response;
  }
}

/** 同步无 after-next 中间件链，用于覆盖同步链编译分支。 */
class SyncMw implements HttpMiddleware {
  handle(_ctx: HttpContext, next: HttpNext) {
    return next();
  }
}

@Controller("/object")
class ObjectController {
  @Get("/")
  index() {
    return { ok: true };
  }
}

const feature = defineModule({
  name: "Bench",
  providers: [BenchController, MiddlewareController, ObjectController, Mw1, Mw2, Mw3, SyncMw],
});

interface Server {
  fetch(input: Request): Promise<Response>;
}

async function createServer(options: { timeout?: number; syncMiddleware?: boolean } = {}) {
  const middleware = options.syncMiddleware
    ? [
        { middleware: SyncMw, module: feature },
        { middleware: SyncMw, module: feature },
        { middleware: SyncMw, module: feature },
      ]
    : [
        { middleware: Mw1, module: feature },
        { middleware: Mw2, module: feature },
        { middleware: Mw3, module: feature },
      ];
  const http = HttpModule.forRoot({
    controllers: [
      { controller: BenchController, module: feature },
      { controller: ObjectController, module: feature },
      { controller: MiddlewareController, module: feature, middleware },
    ],
    server: { port: 0, hostname: "127.0.0.1" },
    timeout: options.timeout ?? 0,
  });
  const app = createApp({ name: "Root", imports: [feature, http] });
  await app.init();
  const server = app.get(HttpServer) as unknown as Server;
  // 触发懒编译
  const warm = await server.fetch(new Request("http://localhost/json"));
  if (!warm.ok) throw new Error("warmup failed");
  if (Bun.env.BENCH_DEBUG_ROUTES === "1")
    console.log(
      "[routes]",
      app
        .get(HttpServer)
        .routes.map((r) => `${r.method} ${r.path}`)
        .join(", "),
    );
  return { server, app };
}

const ITERATIONS = Number(Bun.env.BENCH_ITERATIONS ?? 20_000);
const ROUNDS = Number(Bun.env.BENCH_ROUNDS ?? 5);
const WARMUP = 3_000;

interface Workload {
  readonly name: string;
  readonly request: () => Request;
  readonly timeout?: number;
  readonly syncMiddleware?: boolean;
}

const WORKLOADS: readonly Workload[] = [
  { name: "fast-json", request: () => new Request("http://localhost/json") },
  { name: "fast-params", request: () => new Request("http://localhost/users/123") },
  { name: "fast-object", request: () => new Request("http://localhost/object") },
  { name: "mw(3 async)", request: () => new Request("http://localhost/mw") },
  {
    name: "mw(3 async) + timeout 30s",
    request: () => new Request("http://localhost/mw"),
    timeout: 30_000,
  },
  {
    name: "mw(3 sync)",
    request: () => new Request("http://localhost/mw"),
    syncMiddleware: true,
  },
  {
    name: "post(echo)",
    request: () =>
      new Request("http://localhost/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"name":"sunx"}',
      }),
  },
];

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function heapMiB(): number {
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

async function main() {
  const cache = new Map<string, { server: Server; app: unknown }>();
  const getServer = async (workload: Workload) => {
    const key = `${workload.timeout ?? 0}:${workload.syncMiddleware ?? false}`;
    let entry = cache.get(key);
    if (!entry) {
      entry = (await createServer({
        timeout: workload.timeout,
        syncMiddleware: workload.syncMiddleware,
      })) as { server: Server; app: unknown };
      cache.set(key, entry);
    }
    return entry.server;
  };

  // 预创建所有 server，避免测量期混入启动开销
  for (const workload of WORKLOADS) await getServer(workload);
  for (const workload of WORKLOADS) {
    const server = await getServer(workload);
    const response = await server.fetch(workload.request());
    console.log(
      `[sanity] ${workload.name}: ${response.status} ${JSON.stringify(await response.text()).slice(0, 80)} mw=${response.headers.get("x-mw-1")}/${response.headers.get("x-mw-3")} ct=${response.headers.get("content-type")}`,
    );
  }

  const results: {
    name: string;
    ns: number;
    heapKiB: number;
  }[] = [];
  const perRound = new Map<string, number[]>();

  for (let round = 0; round < ROUNDS; round++) {
    for (const workload of WORKLOADS) {
      const server = await getServer(workload);
      for (let i = 0; i < WARMUP; i++) await server.fetch(workload.request());
      const beforeHeap = heapMiB();
      const start = Bun.nanoseconds();
      for (let i = 0; i < ITERATIONS; i++) await server.fetch(workload.request());
      const elapsed = Bun.nanoseconds() - start;
      const heapKiB = (heapMiB() - beforeHeap) * 1024;
      const ns = elapsed / ITERATIONS;
      const list = perRound.get(workload.name) ?? [];
      list.push(ns);
      perRound.set(workload.name, list);
      // 每轮堆增量只报告最后一轮，作为分配率参考
      if (round === ROUNDS - 1) results.push({ name: workload.name, ns, heapKiB });
    }
  }

  console.log(`process-inproc bench | Bun ${Bun.version} | ${ITERATIONS} ops × ${ROUNDS} rounds`);
  console.log(
    "workload".padEnd(32),
    "median ns/op".padStart(14),
    "min ns/op".padStart(12),
    "heapΔ KiB".padStart(12),
  );
  for (const workload of WORKLOADS) {
    const values = perRound.get(workload.name)!;
    const last = results.find((r) => r.name === workload.name)!;
    console.log(
      workload.name.padEnd(32),
      median(values).toFixed(1).padStart(14),
      Math.min(...values)
        .toFixed(1)
        .padStart(12),
      last.heapKiB.toFixed(0).padStart(12),
    );
  }
}

await main();
