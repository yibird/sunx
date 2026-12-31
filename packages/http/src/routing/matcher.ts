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
  shortStatics: Map<number, TrieNode<T>> | undefined;
  shortPrefix: string | undefined;
  linearStatics: readonly (readonly [string, TrieNode<T>])[] | undefined;
  hashedStatics: Map<number, readonly [string, TrieNode<T>]> | undefined;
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

const mkNode = <T>(): TrieNode<T> => ({
  onlyKey: undefined,
  onlyChild: undefined,
  onlySegs: 1,
  statics: undefined,
  shortStatics: undefined,
  shortPrefix: undefined,
  linearStatics: undefined,
  hashedStatics: undefined,
  param: undefined,
  wild: undefined,
  leaf: undefined,
  tailLeaf: undefined,
});

function decodeSeg(value: string): string {
  if (value.indexOf("%") === -1 || /%(?![\da-fA-F]{2})/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Decode ASCII escapes in one pass. Keep independent recovery for invalid or UTF-8 escapes. */
function decodeEscapedTail(raw: string): string {
  if (!/%(?![0-7][\da-fA-F])/.test(raw)) return decodeURIComponent(raw);
  let start = 0;
  let slash = raw.indexOf("/", start);
  if (slash === -1) return decodeSeg(raw);
  let tail = decodeSeg(raw.slice(0, slash));
  do {
    start = slash + 1;
    slash = raw.indexOf("/", start);
    tail += "/" + decodeSeg(raw.slice(start, slash === -1 ? raw.length : slash));
  } while (slash !== -1);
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

function shortKey(path: string, start: number, end: number): number {
  const size = end - start;
  if (size > 4) return -1;
  let key = 1;
  for (let index = start; index < end; index++) {
    const value = path.charCodeAt(index);
    if (value > 127) return -1;
    key = (key << 7) | value;
  }
  return key;
}

function spanKey(path: string, start: number, end: number): number {
  let result = 0;
  for (let index = start; index < end; index++) {
    result = (Math.imul(result, 31) + path.charCodeAt(index)) | 0;
  }
  return result;
}

function findHashed<T>(
  entries: Map<number, readonly [string, TrieNode<T>]>,
  path: string,
  start: number,
  end: number,
): TrieNode<T> | undefined {
  if (end - start > 64) return undefined;
  const entry = entries.get(spanKey(path, start, end));
  return entry !== undefined && entry[0].length === end - start && path.startsWith(entry[0], start)
    ? entry[1]
    : undefined;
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
    const keys = [...node.statics.keys()];
    const first = keys[0]!;
    let prefix = "";
    if (keys.some((key) => key.length > 4)) {
      let common = first.length;
      for (const key of keys) {
        let index = 0;
        while (index < common && key.charCodeAt(index) === first.charCodeAt(index)) index++;
        common = index;
      }
      prefix = first.slice(0, common);
    }
    const shortStatics = new Map<number, TrieNode<T>>();
    for (const [key, child] of node.statics) {
      const encoded = shortKey(key, prefix.length, key.length);
      if (encoded === -1) break;
      shortStatics.set(encoded, child);
    }
    if (shortStatics.size === node.statics.size) {
      node.shortStatics = shortStatics;
      if (prefix.length !== 0) node.shortPrefix = prefix;
      node.statics = undefined;
    }
  }
  if (node.statics !== undefined && node.statics.size <= 6) {
    node.linearStatics = [...node.statics];
    node.statics = undefined;
  }
  if (node.statics !== undefined && node.statics.size >= 16) {
    const entries = new Map<number, readonly [string, TrieNode<T>]>();
    for (const [label, child] of node.statics) {
      if (label.length > 64) break;
      const key = spanKey(label, 0, label.length);
      if (entries.has(key)) break;
      entries.set(key, [label, child]);
    }
    if (entries.size === node.statics.size) {
      node.hashedStatics = entries;
      node.statics = undefined;
    }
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
    const segs = path.slice(1).split("/");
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

function findLinear<T>(
  entries: readonly (readonly [string, TrieNode<T>])[],
  path: string,
  start: number,
  end: number,
): TrieNode<T> | undefined {
  const length = end - start;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry[0].length === length && path.startsWith(entry[0], start)) return entry[1];
  }
  return undefined;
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
  if (onlyKey !== undefined) {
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
    if (node.param === undefined && node.wild === undefined) {
      if (node.tailLeaf === undefined) return undefined;
      ensureScratch(depth * 2 + 1)[depth * 2] = pos;
      return node.tailLeaf;
    }
  }

  const slash = path.indexOf("/", pos);
  const segEnd = slash === -1 ? len : slash;
  const nextPos = slash === -1 ? len + 1 : slash + 1;
  const off = depth * 2;
  const buf = off + 1 < scratch.length ? scratch : ensureScratch(off + 1);
  buf[off] = pos;
  buf[off + 1] = segEnd;

  const prefix = node.shortPrefix;
  const child =
    node.shortStatics !== undefined
      ? prefix === undefined
        ? node.shortStatics.get(shortKey(path, pos, segEnd))
        : pos + prefix.length <= segEnd && path.startsWith(prefix, pos)
          ? node.shortStatics.get(shortKey(path, pos + prefix.length, segEnd))
          : undefined
      : node.linearStatics !== undefined
        ? findLinear(node.linearStatics, path, pos, segEnd)
        : node.hashedStatics !== undefined
          ? findHashed(node.hashedStatics, path, pos, segEnd)
          : node.statics?.get(path.slice(pos, segEnd));
  if (child !== undefined) {
    const hit = searchTrieLazy(child, path, len, nextPos, depth + 1);
    if (hit !== undefined) return hit;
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

function dynamicLeaf<T>(root: TrieNode<T> | undefined, path: string) {
  if (root === undefined) return undefined;
  if (path === "/") {
    scratch[0] = 1; // The root wildcard captures the empty suffix after '/'.
    return root.tailLeaf;
  }
  return searchTrieLazy(root, path, path.length, 1, 0);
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
  const leaf = dynamicLeaf(matcher.dynamicByMethod[method], path);
  lastMatchedParams = leaf === undefined ? undefined : buildLeafParams(leaf, path, scratch);
  return leaf?.route;
}

export function matchCompiledRoute<T>(
  matcher: CompiledRouteMatcher<T>,
  method: string,
  path: string,
): RouteMatch<T> | undefined {
  const exact = matcher.staticByMethod[method]?.get(path);
  if (exact !== undefined) return exact;
  const leaf = dynamicLeaf(matcher.dynamicByMethod[method], path);
  if (leaf === undefined) return undefined;
  return { route: leaf.route, params: buildLeafParams(leaf, path, scratch) };
}
