/**
 * 组件级算法加速微基准：量化从线性扫描升级为 Segment Trie 与分桶时间轮后的数量级提升。
 *
 * 运行：bun ./packages/http/bench/algorithmic.bench.ts
 *
 * 对比四项核心热路径算法：
 *   1. 动态路由匹配（N=250 / 1,000 / 2,500）：旧版 O(N) 线性遍历 vs 新版按 Method 分片的 O(depth) Segment Trie + 单子静态直比 + 零分配切片
 *   2. 高并发超时轮 tick 维护（10,000 条 30s 在途请求）：旧版 Set 全表扫描 O(N) vs 新版分桶时间轮 O(1) 槽位检查
 *   3. 单次请求超时挂载与取消：原生 setTimeout/clearTimeout vs O(1) 粗粒度时间轮 + 槽位空闲链表
 *   4. URL 路径提取：WHATWG new URL(url).pathname vs 单遍零分配 extractPathname
 */
import { extractPathname } from "../src/middleware/index.ts";
import { compileRouteMatcher, matchCompiledRoute } from "../src/routing/index.ts";
import { RequestTracker } from "../src/server/index.ts";
import type { HttpMethod } from "../src/types.ts";

interface BenchRoute {
  readonly info: { readonly method: HttpMethod; readonly path: string };
  readonly id: number;
}

/** 与重构前 packages/http/src/route/matcher.ts 等价的线性动态路由匹配器，仅作基线对比。 */
interface LegacyDynRoute {
  readonly route: BenchRoute;
  readonly segments: readonly string[];
  readonly wildcardTail: boolean;
}

function compileLegacyLinear(routes: readonly BenchRoute[]) {
  const dynamic: LegacyDynRoute[] = [];
  for (const route of routes) {
    const segments = route.info.path.split("/").filter(Boolean);
    dynamic.push({
      route,
      segments,
      wildcardTail: segments.length > 0 && segments[segments.length - 1] === "*",
    });
  }
  return dynamic;
}

function matchLegacyLinear(
  dynamic: readonly LegacyDynRoute[],
  method: string,
  pathname: string,
): { route: BenchRoute; params: Record<string, string> } | undefined {
  const reqSegs = pathname.split("/").filter(Boolean);
  for (const entry of dynamic) {
    if (entry.route.info.method !== method) continue;
    const { segments, wildcardTail } = entry;
    if (wildcardTail) {
      if (reqSegs.length < segments.length) continue;
    } else if (reqSegs.length !== segments.length) {
      continue;
    }
    let ok = true;
    const params: Record<string, string> = {};
    for (let i = 0; i < segments.length; i++) {
      const pat = segments[i]!;
      const seg = reqSegs[i]!;
      if (pat === "*") {
        params["*"] = wildcardTail && i === segments.length - 1 ? reqSegs.slice(i).join("/") : seg;
      } else if (pat.startsWith(":")) {
        params[pat.slice(1)] = seg;
      } else if (pat !== seg) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: entry.route, params };
  }
  return undefined;
}

function buildRoutes(resources: number): BenchRoute[] {
  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
  const routes: BenchRoute[] = [];
  let id = 0;
  for (let r = 0; r < resources; r++) {
    for (const method of methods) {
      routes.push({
        info: { method, path: `/api/v1/res${String(r).padStart(3, "0")}/:orgId/items/:itemId` },
        id: id++,
      });
    }
  }
  return routes;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function measure(
  label: string,
  ops: number,
  rounds: number,
  baselineFn: () => unknown,
  optimizedFn: () => unknown,
): void {
  const baseNs: number[] = [];
  const optNs: number[] = [];
  let sink: unknown;

  for (let i = 0; i < Math.min(2_000, ops); i++) {
    sink = [baselineFn(), optimizedFn()];
  }

  for (let r = 0; r < rounds; r++) {
    const t0 = Bun.nanoseconds();
    for (let i = 0; i < ops; i++) sink = baselineFn();
    baseNs.push((Bun.nanoseconds() - t0) / ops);

    const t1 = Bun.nanoseconds();
    for (let i = 0; i < ops; i++) sink = optimizedFn();
    optNs.push((Bun.nanoseconds() - t1) / ops);
  }

  void sink;
  const b = median(baseNs);
  const o = median(optNs);
  const ratio = b / o;
  console.log(
    label.padEnd(48),
    `${b.toFixed(1)} ns`.padStart(14),
    `${o.toFixed(1)} ns`.padStart(13),
    `${ratio.toFixed(1)}x`.padStart(10),
  );
}

console.log(`algorithmic bench | Bun ${Bun.version} | median of 5 rounds`);
console.log(
  "benchmark".padEnd(48),
  "baseline".padStart(14),
  "optimized".padStart(13),
  "speedup".padStart(10),
);
console.log("-".repeat(89));

// 1. Dynamic route matching scaling: N = 250, 1,000, 2,500
for (const [resources, ops] of [
  [50, 20_000],
  [200, 5_000],
  [500, 2_000],
] as const) {
  const total = resources * 5;
  const routes = buildRoutes(resources);
  const legacy = compileLegacyLinear(routes);
  const trie = compileRouteMatcher(routes);
  const lastRes = `res${String(resources - 1).padStart(3, "0")}`;
  const hitPath = `/api/v1/${lastRes}/org42/items/item99`;
  const missPath = "/api/v1/unknown/org42/items/item99";

  const a = matchLegacyLinear(legacy, "DELETE", hitPath);
  const b = matchCompiledRoute(trie, "DELETE", hitPath);
  if (!a || !b || a.route.id !== b.route.id || b.params?.itemId !== "item99") {
    throw new Error(`${total}-route sanity mismatch`);
  }

  measure(
    `route-match (${total} dyn routes, tail hit)`,
    ops,
    5,
    () => matchLegacyLinear(legacy, "DELETE", hitPath),
    () => matchCompiledRoute(trie, "DELETE", hitPath),
  );
  measure(
    `route-match (${total} dyn routes, miss)`,
    ops,
    5,
    () => matchLegacyLinear(legacy, "DELETE", missPath),
    () => matchCompiledRoute(trie, "DELETE", missPath),
  );
}

// 2. High-concurrency timeout wheel tick maintenance (10,000 active in-flight requests)
// Legacy RequestTracker scanned the entire Set on every 250ms tick; new wheel inspects only the due bucket.
{
  const ACTIVE = 10_000;
  // Use a long deadline (> total monotonic benchmark ticks * 250ms) so the virtual clock stays strictly monotonic
  const HORIZON_MS = 10_000_000;
  let now = 100_000;
  const noop = () => {};
  const legacySet = new Set<{ deadline: number; onTimeout: () => void }>();
  const tracker = new RequestTracker<{ abort(): void }>(() => now);
  try {
    for (let i = 0; i < ACTIVE; i++) {
      legacySet.add({ deadline: now + HORIZON_MS, onTimeout: noop });
      tracker.scheduleTimeout(HORIZON_MS, noop);
    }

    let fired = 0;
    const legacyTick = () => {
      for (const entry of legacySet) {
        if (entry.deadline <= now) {
          legacySet.delete(entry);
          fired++;
          entry.onTimeout();
        }
      }
      return fired;
    };

    const wheelTick = () => {
      now += 250;
      tracker.tick();
      return now;
    };

    measure("timeout tick (10,000 active reqs, O(1) vs Set)", 2_000, 5, legacyTick, wheelTick);
  } finally {
    tracker.clear();
  }
}

// 3. Single-request timeout arm + cancel vs native setTimeout/clearTimeout
{
  const noop = () => {};
  const tracker = new RequestTracker<{ abort(): void }>();
  try {
    measure(
      "timeout arm+cancel (30s, O(1) wheel)",
      20_000,
      5,
      () => {
        const t = setTimeout(noop, 30_000);
        clearTimeout(t);
      },
      () => {
        const cancel = tracker.scheduleTimeout(30_000, noop);
        cancel();
      },
    );
  } finally {
    tracker.clear();
  }
}

// 4. URL pathname extraction vs WHATWG new URL()
{
  const sampleUrl = "http://127.0.0.1:3000/api/v1/users/42/orders?page=2&sort=desc#top";
  if (extractPathname(sampleUrl) !== new URL(sampleUrl).pathname) {
    throw new Error("extractPathname sanity mismatch");
  }
  measure(
    "extractPathname vs new URL().pathname",
    100_000,
    5,
    () => new URL(sampleUrl).pathname,
    () => extractPathname(sampleUrl),
  );
}
