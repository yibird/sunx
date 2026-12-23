// @sunxjs/transform-ignore
import type { RouteInfo } from "../types.ts";
import { canonicalRoutePath } from "./path.ts";

type Routable = { readonly info: Pick<RouteInfo, "method" | "path"> };

interface ParamBinding {
  readonly index: number;
  readonly name: string;
}

const PROTO_SENSITIVE = new Set(["__proto__", "constructor", "prototype"]);

interface CompiledLeaf<T> {
  readonly route: T;
  readonly p0Idx: number;
  readonly p0Name: string;
  readonly p1Idx: number;
  readonly p1Name: string;
  readonly restParams: readonly ParamBinding[] | undefined;
  readonly tailStart: number;
  readonly nullProto: boolean;
}

interface TrieNode<T> {
  onlyKey: string | undefined;
  onlyChild: TrieNode<T> | undefined;
  onlySegs: number;
  statics: Map<string, TrieNode<T>> | undefined;
  param: TrieNode<T> | undefined;
  wild: TrieNode<T> | undefined;
  leaf: CompiledLeaf<T> | undefined;
  tailLeaf: CompiledLeaf<T> | undefined;
}

export interface RouteMatch<T> {
  readonly route: T;
  readonly params?: Record<string, string>;
}

export interface CompiledRouteMatcher<T> {
  readonly staticByMethod: Record<string, Map<string, RouteMatch<T>>>;
  readonly dynamicByMethod: Record<string, TrieNode<T>>;
}

export const EMPTY_ROUTE_MATCHER: CompiledRouteMatcher<never> = Object.freeze({
  staticByMethod: Object.freeze(Object.create(null)),
  dynamicByMethod: Object.freeze(Object.create(null)),
});

const mkNode = <T>(): TrieNode<T> => ({
  onlyKey: undefined,
  onlyChild: undefined,
  onlySegs: 1,
  statics: undefined,
  param: undefined,
  wild: undefined,
  leaf: undefined,
  tailLeaf: undefined,
});

function decodeSeg(value: string): string {
  if (value.indexOf("%") === -1) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Decode ASCII escapes in one pass. Keep independent recovery for invalid or UTF-8 escapes. */
function decodeEscapedTail(raw: string): string {
  if (!/%(?![0-7][\da-fA-F])/.test(raw)) return decodeURIComponent(raw);
  const parts = raw.split("/");
  let tail = decodeSeg(parts[0]!);
  for (let i = 1; i < parts.length; i++) tail += "/" + decodeSeg(parts[i]!);
  return tail;
}

function isPureSingleStatic<T>(node: TrieNode<T>): boolean {
  return (
    node.onlyKey !== undefined &&
    node.statics === undefined &&
    node.param === undefined &&
    node.wild === undefined &&
    node.leaf === undefined &&
    node.tailLeaf === undefined
  );
}

function compressTrie<T>(node: TrieNode<T>): void {
  while (isPureSingleStatic(node) && isPureSingleStatic(node.onlyChild!)) {
    const child = node.onlyChild!;
    node.onlyKey = `${node.onlyKey!}/${child.onlyKey!}`;
    node.onlyChild = child.onlyChild;
    node.onlySegs += child.onlySegs;
  }
  if (node.onlyChild !== undefined) compressTrie(node.onlyChild);
  if (node.statics !== undefined) {
    for (const child of node.statics.values()) compressTrie(child);
  }
  if (node.param !== undefined) compressTrie(node.param);
  if (node.wild !== undefined) compressTrie(node.wild);
}

export function compileRouteMatcher<T extends Routable>(
  routesList: readonly T[],
): CompiledRouteMatcher<T> {
  const staticByMethod = Object.create(null) as Record<string, Map<string, RouteMatch<T>>>;
  const dynamicByMethod = Object.create(null) as Record<string, TrieNode<T>>;
  for (const route of routesList) {
    const { method } = route.info;
    const path = canonicalRoutePath(route.info.path);
    if (!path.includes(":") && !path.includes("*")) {
      (staticByMethod[method] ??= new Map()).set(path, { route });
      continue;
    }
    const segs = path === "/" ? [] : path.slice(1).split("/");
    const tail = segs[segs.length - 1] === "*";
    const limit = tail ? segs.length - 1 : segs.length;
    let node = (dynamicByMethod[method] ??= mkNode<T>());
    let p0Idx = -1;
    let p0Name = "";
    let p1Idx = -1;
    let p1Name = "";
    let restParams: ParamBinding[] | undefined;
    let paramCount = 0;
    let nullProto = tail;
    for (let i = 0; i < limit; i++) {
      const seg = segs[i]!;
      if (seg === "*" || seg.startsWith(":")) {
        const name = seg === "*" ? "*" : seg.slice(1);
        if (PROTO_SENSITIVE.has(name)) nullProto = true;
        if (paramCount === 0) {
          p0Idx = i;
          p0Name = name;
        } else if (paramCount === 1) {
          p1Idx = i;
          p1Name = name;
        } else {
          (restParams ??= []).push({ index: i, name });
        }
        paramCount++;
        node = seg === "*" ? (node.wild ??= mkNode<T>()) : (node.param ??= mkNode<T>());
      } else if (node.statics === undefined && node.onlyKey === undefined) {
        node.onlyKey = seg;
        node = node.onlyChild = mkNode<T>();
      } else if (node.onlyKey === seg) {
        node = node.onlyChild!;
      } else {
        let map = node.statics;
        if (!map) {
          map = new Map([[node.onlyKey!, node.onlyChild!]]);
          node.statics = map;
          node.onlyKey = node.onlyChild = undefined;
        }
        let next = map.get(seg);
        if (!next) map.set(seg, (next = mkNode<T>()));
        node = next;
      }
    }
    const leaf: CompiledLeaf<T> = {
      route,
      p0Idx,
      p0Name,
      p1Idx,
      p1Name,
      restParams,
      tailStart: tail ? limit : -1,
      nullProto,
    };
    if (tail) node.tailLeaf ??= leaf;
    else node.leaf ??= leaf;
  }
  for (const method of Object.keys(dynamicByMethod)) {
    compressTrie(dynamicByMethod[method]!);
  }
  return { staticByMethod, dynamicByMethod };
}

let scratch = new Int32Array(128);

function ensureScratch(pos: number): Int32Array {
  if (pos < scratch.length) return scratch;
  let cap = scratch.length;
  while (cap <= pos) cap <<= 1;
  const grown = new Int32Array(cap);
  grown.set(scratch);
  scratch = grown;
  return grown;
}

function searchTrieLazy<T>(
  node: TrieNode<T>,
  path: string,
  len: number,
  pos: number,
  depth: number,
): CompiledLeaf<T> | undefined {
  if (pos > len) return node.leaf;

  const onlyKey = node.onlyKey;
  if (onlyKey !== undefined && node.param === undefined && node.wild === undefined) {
    const kLen = onlyKey.length;
    const after = pos + kLen;
    if (after <= len && path.startsWith(onlyKey, pos)) {
      if (after === len) {
        const hit = node.onlyChild!.leaf;
        if (hit !== undefined) return hit;
      } else if (path.charCodeAt(after) === 47) {
        const hit = searchTrieLazy(node.onlyChild!, path, len, after + 1, depth + node.onlySegs);
        if (hit !== undefined) return hit;
      }
    }
    if (node.tailLeaf === undefined) return undefined;
    const buf = ensureScratch(depth * 2 + 1);
    buf[depth * 2] = pos;
    return node.tailLeaf;
  }

  const slash = path.indexOf("/", pos);
  const segEnd = slash === -1 ? len : slash;
  const nextPos = slash === -1 ? len + 1 : slash + 1;
  const off = depth * 2;
  const buf = off + 1 < scratch.length ? scratch : ensureScratch(off + 1);
  buf[off] = pos;
  buf[off + 1] = segEnd;

  if (onlyKey !== undefined) {
    if (node.onlySegs === 1) {
      if (segEnd - pos === onlyKey.length && path.startsWith(onlyKey, pos)) {
        const hit = searchTrieLazy(node.onlyChild!, path, len, nextPos, depth + 1);
        if (hit !== undefined) return hit;
      }
    } else {
      const after = pos + onlyKey.length;
      if (after <= len && path.startsWith(onlyKey, pos)) {
        if (after === len) {
          const hit = node.onlyChild!.leaf;
          if (hit !== undefined) return hit;
        } else if (path.charCodeAt(after) === 47) {
          const hit = searchTrieLazy(node.onlyChild!, path, len, after + 1, depth + node.onlySegs);
          if (hit !== undefined) return hit;
        }
      }
    }
  } else if (node.statics !== undefined) {
    const child = node.statics.get(path.slice(pos, segEnd));
    if (child !== undefined) {
      const hit = searchTrieLazy(child, path, len, nextPos, depth + 1);
      if (hit !== undefined) return hit;
    }
  }
  if (node.param !== undefined && segEnd > pos) {
    const hit = searchTrieLazy(node.param, path, len, nextPos, depth + 1);
    if (hit !== undefined) return hit;
  }
  if (node.wild !== undefined) {
    const hit = searchTrieLazy(node.wild, path, len, nextPos, depth + 1);
    if (hit !== undefined) return hit;
  }
  return node.tailLeaf;
}

function buildLeafParams<T>(
  leaf: CompiledLeaf<T>,
  path: string,
  offsets: Int32Array,
): Record<string, string> {
  const { p0Idx, p1Idx, restParams, tailStart, nullProto } = leaf;
  if (!nullProto && tailStart === -1 && restParams === undefined) {
    if (p0Idx === -1) return {};
    const i0 = p0Idx * 2;
    const v0 = decodeSeg(path.slice(offsets[i0]!, offsets[i0 + 1]!));
    // Plain property assignment avoids the runtime computed-key literal allocation path.
    const params = {} as Record<string, string>;
    params[leaf.p0Name] = v0;
    if (p1Idx === -1) return params;
    const i1 = p1Idx * 2;
    const v1 = decodeSeg(path.slice(offsets[i1]!, offsets[i1 + 1]!));
    params[leaf.p1Name] = v1;
    return params;
  }
  const params = (nullProto ? Object.create(null) : {}) as Record<string, string>;
  if (p0Idx !== -1) {
    const i0 = p0Idx * 2;
    params[leaf.p0Name] = decodeSeg(path.slice(offsets[i0]!, offsets[i0 + 1]!));
    if (p1Idx !== -1) {
      const i1 = p1Idx * 2;
      params[leaf.p1Name] = decodeSeg(path.slice(offsets[i1]!, offsets[i1 + 1]!));
      if (restParams !== undefined) {
        for (let i = 0; i < restParams.length; i++) {
          const b = restParams[i]!;
          const idx = b.index * 2;
          params[b.name] = decodeSeg(path.slice(offsets[idx]!, offsets[idx + 1]!));
        }
      }
    }
  }
  if (tailStart !== -1) {
    const tailPos = offsets[tailStart * 2]!;
    const raw = path.slice(tailPos);
    params["*"] = raw.includes("%") ? decodeEscapedTail(raw) : raw;
  }
  return params;
}

export let lastMatchedParams: Record<string, string> | undefined;

/**
 * Zero-wrapper internal route lookup for `HttpServer.#dispatch`: returns the matched route
 * directly and exposes extracted `params` (if any) via `lastMatchedParams`.
 */
export function matchRouteFast<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): T | undefined {
  const exact = matcher.staticByMethod[method]?.get(path);
  if (exact !== undefined) {
    lastMatchedParams = undefined;
    return exact.route;
  }
  const root = matcher.dynamicByMethod[method];
  if (root === undefined) return undefined;
  if (path === "/") {
    const leaf = root.leaf ?? root.tailLeaf;
    if (leaf === undefined) return undefined;
    if (leaf.tailStart !== -1) {
      const p = Object.create(null) as Record<string, string>;
      p["*"] = "";
      lastMatchedParams = p;
    } else {
      lastMatchedParams = {};
    }
    return leaf.route;
  }
  const leaf = searchTrieLazy(root, path, path.length, 1, 0);
  if (leaf === undefined) return undefined;
  lastMatchedParams = buildLeafParams(leaf, path, scratch);
  return leaf.route;
}

export function matchCompiledRoute<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): RouteMatch<T> | undefined {
  const exact = matcher.staticByMethod[method]?.get(path);
  if (exact !== undefined) return exact;
  const root = matcher.dynamicByMethod[method];
  if (root === undefined) return undefined;
  if (path === "/") {
    const leaf = root.leaf ?? root.tailLeaf;
    if (leaf === undefined) return undefined;
    if (leaf.tailStart !== -1) {
      const p = Object.create(null) as Record<string, string>;
      p["*"] = "";
      return { route: leaf.route, params: p };
    }
    return { route: leaf.route, params: {} };
  }
  const leaf = searchTrieLazy(root, path, path.length, 1, 0);
  if (leaf === undefined) return undefined;
  return { route: leaf.route, params: buildLeafParams(leaf, path, scratch) };
}
