import type { RouteInfo } from "../types.ts";

type Routable = { readonly info: Pick<RouteInfo, "method" | "path"> };
interface DynamicRoute<T> {
  readonly route: T;
  readonly method: string;
  readonly segments: readonly string[];
  readonly specificity: readonly number[];
  /** 编译期缓存的段数，避免运行期重复读取数组长度。 */
  readonly length: number;
  /** 末段是否为通配 `*`（决定可接受的实际段数范围）。 */
  readonly tail: boolean;
}

export interface RouteMatch<T> {
  readonly route: T;
  readonly params?: Record<string, string>;
}

export interface CompiledRouteMatcher<T> {
  readonly staticRoutes: ReadonlyMap<string, ReadonlyMap<string, RouteMatch<T>>>;
  readonly dynamicRoutes: readonly DynamicRoute<T>[];
}

function split(path: string): string[] {
  return path === "/" ? [] : path.slice(1).split("/");
}

function decode(value: string): string {
  if (value.indexOf("%") === -1) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 与 `split()` 等价的段数计算，但不分配数组。
 * `split()` 丢弃首字符后按 `/` 切分，因此段数 = 第 1 个字符之后的斜杠数 + 1。
 */
function segmentCount(path: string): number {
  if (path === "/") return 0;
  let slashes = 0;
  for (let i = 1; i < path.length; i++) {
    if (path.charCodeAt(i) === 47) slashes++;
  }
  return slashes + 1;
}

export function compileRouteMatcher<T extends Routable>(
  routes: readonly T[],
): CompiledRouteMatcher<T> {
  const staticRoutes = new Map<string, Map<string, RouteMatch<T>>>();
  const dynamicRoutes: DynamicRoute<T>[] = [];
  for (const route of routes) {
    const { method } = route.info;
    // 与 Request.url 使用相同的路径编码，不解码 %2F 或把 // 当成主机名。
    const url = new URL("http://localhost");
    url.pathname = route.info.path;
    const path = url.pathname;
    if (!path.includes(":") && !path.includes("*")) {
      let methods = staticRoutes.get(path);
      if (!methods) staticRoutes.set(path, (methods = new Map()));
      // 编译期创建一次匹配结果，静态命中不再按请求分配。
      methods.set(method, { route });
      continue;
    }
    const segments = split(path);
    dynamicRoutes.push({
      route,
      method,
      segments,
      specificity: segments.map((s) => (s === "*" ? 0 : s.startsWith(":") ? 1 : 2)),
      length: segments.length,
      tail: segments[segments.length - 1] === "*",
    });
  }
  dynamicRoutes.sort((a, b) => {
    for (let i = 0; i < Math.min(a.specificity.length, b.specificity.length); i++) {
      const difference = b.specificity[i]! - a.specificity[i]!;
      if (difference) return difference;
    }
    return b.segments.length - a.segments.length;
  });
  return { staticRoutes, dynamicRoutes };
}

/**
 * HTTP 注入和 TCP 共享原始路径匹配；仅在整条候选路径匹配后解码参数。
 *
 * 热路径不构造中间段数组：先用段数快速排除不可能的候选，再沿 `path` 逐段扫描，
 * 只为确实需要解码的参数段生成字符串。语义（静态优先、specificity 顺序、尾 `*` 收集、
 * 非尾部 `*`、`/` 特例、解码恰好一次）与逐段数组实现一致。
 */
export function matchCompiledRoute<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): RouteMatch<T> | undefined {
  const exact = matcher.staticRoutes.get(path)?.get(method);
  if (exact !== undefined) return exact;
  const routes = matcher.dynamicRoutes;
  if (routes.length === 0) return;

  const count = segmentCount(path);
  candidates: for (const candidate of routes) {
    if (candidate.method !== method) continue;
    const pattern = candidate.segments;
    const length = candidate.length;
    const tail = candidate.tail;
    if (tail ? count < length && !(path === "/" && length === 1) : count !== length) continue;

    const params: Record<string, string> = Object.create(null);
    // 尾部 `*` 收集从第 i 段起的所有剩余段（各自解码后用 `/` 连接）。
    let tailValue: string | undefined;
    let start = 1;
    for (let i = 0; i < count; i++) {
      let end = path.indexOf("/", start);
      if (end === -1) end = path.length;
      const segment = i < length ? pattern[i] : tail ? "*" : undefined;
      if (segment === "*") {
        const value = path.slice(start, end);
        if (tail && i >= length - 1) {
          // 尾部 `*` 覆盖从通配段起的全部剩余段；超出 pattern 长度的段仍属于同一个参数。
          tailValue = tailValue === undefined ? decode(value) : `${tailValue}/${decode(value)}`;
        } else {
          params["*"] = decode(value);
        }
      } else if (segment !== undefined && segment.startsWith(":")) {
        const value = path.slice(start, end);
        if (!value) continue candidates;
        params[segment.slice(1)] = decode(value);
      } else if (path.slice(start, end) !== segment) {
        continue candidates;
      }
      start = end + 1;
    }
    if (tailValue !== undefined) params["*"] = tailValue;
    return { route: candidate.route, params };
  }
}
