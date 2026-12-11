import type { RouteInfo } from "../types.ts";

type Routable = { readonly info: Pick<RouteInfo, "method" | "path"> };
interface DynamicRoute<T> {
  readonly route: T;
  readonly method: string;
  readonly segments: readonly string[];
  readonly specificity: readonly number[];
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

/** HTTP 注入和 TCP 共享原始路径匹配；仅在整条候选路径匹配后解码参数。 */
export function matchCompiledRoute<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): RouteMatch<T> | undefined {
  const exact = matcher.staticRoutes.get(path)?.get(method);
  if (exact !== undefined) return exact;
  if (matcher.dynamicRoutes.length === 0) return;
  const actual = split(path);
  candidates: for (const candidate of matcher.dynamicRoutes) {
    if (candidate.method !== method) continue;
    const pattern = candidate.segments;
    const tail = pattern[pattern.length - 1] === "*";
    if (
      tail
        ? actual.length < pattern.length && !(path === "/" && pattern.length === 1)
        : actual.length !== pattern.length
    )
      continue;
    for (let i = 0; i < pattern.length; i++) {
      const segment = pattern[i]!;
      if (segment === "*") continue;
      if (segment.startsWith(":") ? !actual[i] : segment !== actual[i]) continue candidates;
    }
    const params: Record<string, string> = Object.create(null);
    for (let i = 0; i < pattern.length; i++) {
      const segment = pattern[i]!;
      if (segment === "*")
        params["*"] =
          tail && i === pattern.length - 1
            ? actual.slice(i).map(decode).join("/")
            : decode(actual[i]!);
      else if (segment.startsWith(":")) params[segment.slice(1)] = decode(actual[i]!);
    }
    return { route: candidate.route, params };
  }
}
