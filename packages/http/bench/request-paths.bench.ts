/** Run from packages/http with bun bench/request-paths.bench.ts [--serve]. */
import { heapStats } from "bun:jsc";
import {
  createSchemaAdapter,
  defineController,
  HttpFactory,
  HttpModule,
  type HttpMiddleware,
} from "../index.ts";

const routes = 1000;
const inFlight = 4096;
const origin = "http://127.0.0.1";
const search = "?q=caf%C3%A9+bar&page=2&tag=a&tag=b&filter=price%3A10&sort=desc";
const headers = {
  cookie:
    "lang=en; theme=dark; sid=abc%20123; tz=UTC; preferences=a%2Cb; region=EU; cart=42; ab=B; consent=1; last=%2Fshop",
  "x-forwarded-for": "192.0.2.85, 198.51.100.32, 10.0.0.1",
};
const query = createSchemaAdapter((value) => ({ value: value as { q: string } }));
const middleware: HttpMiddleware<true>[] = Array.from({ length: 3 }, () => ({
  sync: true,
  handle(_ctx, next) {
    return next();
  },
}));
let release!: () => void;
const gate = new Promise<void>((resolve) => {
  release = resolve;
});
let waiting = 0;
const start = performance.now();
const Controller = defineController((r) => {
  r.get("/cookie", (ctx) => ctx.cookies.get("sid"));
  r.get("/ip", (ctx) => ctx.ip);
  r.get("/query", { query }, (ctx) => ctx.query.q);
  r.get("/lookup", { query, middleware }, (ctx) => ({
    sid: ctx.cookies.get("sid"),
    ip: ctx.ip,
    q: ctx.query.q,
  }));
  r.get("/wait", async (ctx) => {
    const sid = ctx.cookies.get("sid");
    const ip = ctx.ip;
    waiting++;
    await gate;
    return { sid, ip };
  });
  for (let i = 0; i < routes; i++) r.get("/catalog/" + i, { middleware }, () => String(i));
});
const app = await HttpFactory.create(
  {
    imports: [
      HttpModule.forRoot({ server: { port: 0, hostname: "127.0.0.1", trustedProxies: 2 } }),
    ],
    providers: [Controller],
  },
  { autoBootstrap: true, logger: false },
);
const bootstrapMs = performance.now() - start;
const paths = ["/cookie", "/ip", "/query" + search, "/lookup" + search];
const expected = [
  "abc 123",
  "198.51.100.32",
  "café bar",
  JSON.stringify({ sid: "abc 123", ip: "198.51.100.32", q: "café bar" }),
];
const request = (url: string) => new Request(origin + url, { headers });
function heap() {
  Bun.gc(true);
  return heapStats().heapSize;
}
async function measure() {
  const readyHeap = heap();
  for (let i = 0; i < paths.length; i++) {
    const res = await app.inject(request(paths[i]!));
    if (res.status !== 200 || (await res.text()) !== expected[i]) throw new Error(paths[i]);
  }
  const catalog = Array.from({ length: routes }, (_, i) => "/catalog/" + i);
  for (let i = 0; i < routes; i++) {
    if ((await (await app.inject(request(catalog[i]!))).text()) !== String(i))
      throw new Error(catalog[i]);
  }
  const warmHeap = heap();
  const samples: Record<string, number[]> = {};
  const iterations = 10000;
  for (const path of [...paths, "/catalog"]) {
    const ns = (samples[path.split("?")[0]!] = [] as number[]);
    for (let round = -1; round < 7; round++) {
      const t = Bun.nanoseconds();
      for (let i = 0; i < iterations; i++) {
        const res = await app.inject(request(path === "/catalog" ? catalog[i % routes]! : path));
        if (res.status !== 200) throw new Error(path);
      }
      if (round >= 0) ns.push((Bun.nanoseconds() - t) / iterations);
    }
  }
  const idleHeap = heap();
  const pending = Array.from({ length: inFlight }, () => app.inject(request("/wait")));
  if (waiting !== inFlight) throw new Error("Pending request count mismatch");
  const busyHeap = heap();
  release();
  for (const res of await Promise.all(pending)) if (res.status !== 200) throw new Error("/wait");
  console.log(
    JSON.stringify({
      bun: Bun.version,
      routes,
      bootstrapMs,
      readyHeap,
      warmHeap,
      inFlight,
      idleHeap,
      busyHeap,
      iterations,
      samples,
    }),
  );
}
if (Bun.argv.includes("--serve")) {
  release();
  const server = await app.listen();
  console.log("READY " + server.url);
  console.log(JSON.stringify({ path: paths[3], headers, body: expected[3] }));
} else {
  try {
    await measure();
  } finally {
    release();
    await app.close();
  }
}
