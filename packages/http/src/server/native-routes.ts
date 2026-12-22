// @sunxjs/transform-ignore
import { canonicalRoutePath } from "../routing/path.ts";
import type { HttpMethod, RouteInfo } from "../types.ts";

const NATIVE_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/**
 * 128-byte ASCII lookup table for static path segments that match Bun's native router verbatim.
 * Replaces RegExp validation during large route-table compilation.
 */
const NATIVE_STATIC_CHAR = (() => {
  const table = new Uint8Array(128);
  const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~!$&'()+,;=@-";
  for (let i = 0; i < allowed.length; i++) table[allowed.charCodeAt(i)] = 1;
  return table;
})();

const FORBIDDEN_PARAM = new Set(["__proto__", "constructor", "prototype"]);
const isDynSeg = (s: string) => s.charCodeAt(0) === 58 || s === "*";
const EMPTY_SEGMENTS: readonly string[] = [];
const segsOf = (p: string) => (p === "/" ? [] : p.slice(1).split("/"));

function isNativeStaticPath(path: string): boolean {
  if (path === "/") return true;
  if (path.charCodeAt(0) !== 47 || path.endsWith("/")) return false;
  for (let i = 1; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (c === 47) {
      if (path.charCodeAt(i - 1) === 47) return false;
    } else if (c >= 128 || NATIVE_STATIC_CHAR[c] === 0) return false;
  }
  return true;
}

/** Checks whether a single route segment is safe to register in Bun's native route table. */
function isNativeSeg(s: string): boolean {
  const len = s.length;
  if (len === 0) return false;
  // `:param` segment: require JS-identifier characters matching Bun's native param parser.
  if (s.charCodeAt(0) === 58) {
    if (len < 2) return false;
    const c1 = s.charCodeAt(1);
    const startOk = (c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122) || c1 === 95 || c1 === 36;
    if (!startOk) return false;
    for (let i = 2; i < len; i++) {
      const c = s.charCodeAt(i);
      const ok =
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95 ||
        c === 36;
      if (!ok) return false;
    }
    return true;
  }
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || NATIVE_STATIC_CHAR[c] === 0) return false;
  }
  return true;
}

/** True when some request path could be matched by both `a` (no wildcards) and `b`. */
function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const tail = b.length > 0 && b[b.length - 1] === "*";
  const fixed = tail ? b.length - 1 : b.length;
  if (tail ? a.length < b.length : a.length !== b.length) return false;
  for (let i = 0; i < fixed; i++) {
    if (!isDynSeg(a[i]!) && !isDynSeg(b[i]!) && a[i] !== b[i]) return false;
  }
  return true;
}

interface ParsedNativeCandidate<R> {
  readonly route: R;
  readonly path: string;
  readonly method: HttpMethod;
  readonly segs: readonly string[];
  readonly eligible: boolean;
  readonly dynamic: boolean;
  readonly tail: boolean;
}

interface IndexedFixedBucket<R> {
  readonly all: readonly ParsedNativeCandidate<R>[];
  readonly pivot: number;
  readonly dynAtPivot: readonly ParsedNativeCandidate<R>[];
  readonly staticAtPivot: ReadonlyMap<string, readonly ParsedNativeCandidate<R>[]>;
}

/**
 * Indexes fixed-length route candidates by the segment position that minimizes worst-case overlap
 * checks (`dynCount + maxStaticGroupSize`), avoiding O(N^2) startup on large REST tables.
 */
function buildFixedBucket<R>(
  items: readonly ParsedNativeCandidate<R>[],
  len: number,
): IndexedFixedBucket<R> | undefined {
  if (items.length === 1) return undefined;
  if (len === 0 || items.length <= 4) {
    return { all: items, pivot: -1, dynAtPivot: items, staticAtPivot: new Map() };
  }
  let bestPivot = 0;
  let bestWorstCase = Number.POSITIVE_INFINITY;
  const counts = new Map<string, number>();
  for (let k = 0; k < len; k++) {
    // An identical segment at every route cannot narrow the candidate set.
    // If all positions tie, the default pivot (zero) remains valid.
    const first = items[0]!.segs[k]!;
    let same = 1;
    while (same < items.length && items[same]!.segs[k] === first) same++;
    if (same === items.length) continue;
    counts.clear();
    let dyn = 0;
    let maxGroup = 0;
    for (let i = 0; i < items.length; i++) {
      const seg = items[i]!.segs[k]!;
      if (isDynSeg(seg)) {
        dyn++;
      } else {
        const next = (counts.get(seg) ?? 0) + 1;
        counts.set(seg, next);
        if (next > maxGroup) maxGroup = next;
      }
    }
    const worstCase = dyn + maxGroup;
    if (worstCase < bestWorstCase) {
      bestWorstCase = worstCase;
      bestPivot = k;
      // A unique static value per route proves all pairs disjoint in this fixed-length bucket.
      // Tail wildcards are still checked separately in nativeRoutes.
      if (dyn === 0 && maxGroup === 1) return undefined;
    }
  }
  const dynAtPivot: ParsedNativeCandidate<R>[] = [];
  const staticAtPivot = new Map<string, ParsedNativeCandidate<R>[]>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const seg = item.segs[bestPivot]!;
    if (isDynSeg(seg)) {
      dynAtPivot.push(item);
    } else {
      let group = staticAtPivot.get(seg);
      if (group === undefined) {
        group = [];
        staticAtPivot.set(seg, group);
      }
      group.push(item);
    }
  }
  return { all: items, pivot: bestPivot, dynAtPivot, staticAtPivot };
}

/**
 * Selects routes safe to register directly in Bun's native route table with behavior identical to
 * the JS Segment Trie matcher (and therefore to `server.fetch()` / `app.inject()`).
 *
 * Eligible routes are canonical ASCII static or `:param` paths whose param names are unique and
 * safe, and (for dynamic routes) do not overlap with any other dynamic or JS-only route for the
 * same HTTP method. Everything else stays on the `fetch` -> `#dispatch` fallback path.
 */
export function nativeRoutes<R extends { readonly info: RouteInfo }>(runtimes: readonly R[]) {
  const count = runtimes.length;
  const parsed = new Array<ParsedNativeCandidate<R>>(count);
  const tailByMethod = new Map<HttpMethod, ParsedNativeCandidate<R>[]>();
  const rawFixedByMethod = new Map<HttpMethod, Map<number, ParsedNativeCandidate<R>[]>>();

  for (let i = 0; i < count; i++) {
    const route = runtimes[i]!;
    const path = route.info.path;
    const method = route.info.method;
    const canon = canonicalRoutePath(path);
    // Only JS-only or dynamic paths participate in overlap checks. Keep those fully parsed.
    if (
      canon === path &&
      !path.includes(":") &&
      isNativeStaticPath(path) &&
      NATIVE_METHODS.has(method)
    ) {
      parsed[i] = {
        route,
        path,
        method,
        segs: EMPTY_SEGMENTS,
        eligible: true,
        dynamic: false,
        tail: false,
      };
      continue;
    }
    const segs = segsOf(canon);
    let allNativeSeg = true;
    let dynamic = false;
    for (let j = 0; j < segs.length; j++) {
      const s = segs[j]!;
      if (isDynSeg(s)) dynamic = true;
      if (allNativeSeg && !isNativeSeg(s)) allNativeSeg = false;
    }
    const eligible = canon === path && NATIVE_METHODS.has(method) && allNativeSeg;
    const tail = segs.length > 0 && segs[segs.length - 1] === "*";
    const entry: ParsedNativeCandidate<R> = {
      route,
      path,
      method,
      segs,
      eligible,
      dynamic,
      tail,
    };
    parsed[i] = entry;
    if (dynamic || !eligible) {
      if (tail) {
        let list = tailByMethod.get(method);
        if (list === undefined) tailByMethod.set(method, (list = []));
        list.push(entry);
      } else {
        let byLen = rawFixedByMethod.get(method);
        if (byLen === undefined) rawFixedByMethod.set(method, (byLen = new Map()));
        let list = byLen.get(segs.length);
        if (list === undefined) byLen.set(segs.length, (list = []));
        list.push(entry);
      }
    }
  }

  const fixedByMethod = new Map<HttpMethod, Map<number, IndexedFixedBucket<R>>>();
  for (const [method, byLen] of rawFixedByMethod) {
    const indexed = new Map<number, IndexedFixedBucket<R>>();
    for (const [len, items] of byLen) {
      const bucket = buildFixedBucket(items, len);
      if (bucket !== undefined) indexed.set(len, bucket);
    }
    fixedByMethod.set(method, indexed);
  }

  const out: { path: string; method: HttpMethod; route: R; names: string[] }[] = [];
  for (let i = 0; i < count; i++) {
    const a = parsed[i]!;
    if (!a.eligible) continue;
    const names: string[] = [];
    let badParam = false;
    for (let j = 0; j < a.segs.length; j++) {
      const s = a.segs[j]!;
      if (s.charCodeAt(0) === 58) {
        const name = s.slice(1);
        if (FORBIDDEN_PARAM.has(name) || names.includes(name)) {
          badParam = true;
          break;
        }
        names.push(name);
      }
    }
    if (badParam) continue;
    if (a.dynamic) {
      let overlaps = false;
      const tails = tailByMethod.get(a.method);
      if (tails !== undefined) {
        for (let j = 0; j < tails.length; j++) {
          const b = tails[j]!;
          if (b !== a && pathsOverlap(a.segs, b.segs)) {
            overlaps = true;
            break;
          }
        }
      }
      if (!overlaps) {
        const bucket = fixedByMethod.get(a.method)?.get(a.segs.length);
        if (bucket !== undefined) {
          if (bucket.pivot === -1 || isDynSeg(a.segs[bucket.pivot]!)) {
            for (let j = 0; j < bucket.all.length; j++) {
              const b = bucket.all[j]!;
              if (b !== a && pathsOverlap(a.segs, b.segs)) {
                overlaps = true;
                break;
              }
            }
          } else {
            const segAtPivot = a.segs[bucket.pivot]!;
            for (let j = 0; j < bucket.dynAtPivot.length; j++) {
              const b = bucket.dynAtPivot[j]!;
              if (b !== a && pathsOverlap(a.segs, b.segs)) {
                overlaps = true;
                break;
              }
            }
            if (!overlaps) {
              const sameStatic = bucket.staticAtPivot.get(segAtPivot);
              if (sameStatic !== undefined && sameStatic.length > 1) {
                for (let j = 0; j < sameStatic.length; j++) {
                  const b = sameStatic[j]!;
                  if (b !== a && pathsOverlap(a.segs, b.segs)) {
                    overlaps = true;
                    break;
                  }
                }
              }
            }
          }
        }
      }
      if (overlaps) continue;
    }
    out.push({ path: a.path, method: a.method, route: a.route, names });
  }
  return out;
}
