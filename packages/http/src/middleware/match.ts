// @sunxjs/transform-ignore
import { normalizePrefix } from "../routing/path.ts";
import type { HttpMethod, RegisteredMiddleware as HttpMiddleware, RouteInfo } from "../types.ts";
import { isFunc, isNonEmptyString } from "@sunxjs/core/internal";

export const usesBodyLimit = (mw: readonly HttpMiddleware[]): boolean =>
  mw.some((m) => m.captureTransportBodyLength === true);

/** Determines whether `mw` must run for the given route method, path template, and optional `RouteInfo`. */
export function appliesToRoute(
  mw: HttpMiddleware,
  method: string,
  path: string,
  route?: RouteInfo,
): boolean {
  if (route !== undefined && isFunc(mw.matchRoute) && !mw.matchRoute(route)) {
    return false;
  }
  const mwPrefix = mw.pathPrefix;
  if (isNonEmptyString(mwPrefix)) {
    const norm = normalizePrefix(mwPrefix);
    if (norm !== "/") {
      const dyn = path.search(/[:*]/);
      if (dyn === -1) {
        if (path !== norm && !path.startsWith(`${norm}/`)) return false;
      } else {
        const staticHead = path.slice(0, dyn);
        if (
          staticHead !== norm &&
          !staticHead.startsWith(`${norm}/`) &&
          !norm.startsWith(staticHead)
        ) {
          return false;
        }
      }
    }
  }
  const methods = mw.matchMethods;
  if (methods !== undefined && !methods.includes(method as HttpMethod)) {
    return false;
  }
  const matchPaths = mw.matchPaths;
  if (matchPaths === undefined) return true;
  if (matchPaths.length === 0) return false;
  const dyn = path.search(/[:*]/);
  if (dyn === -1) {
    return matchPaths.some((p) => normalizePrefix(p) === path);
  }
  const prefix = path.slice(0, dyn);
  return matchPaths.some((p) => normalizePrefix(p).startsWith(prefix));
}

/**
 * Determines whether `mw` applies to a concrete incoming HTTP request (e.g. `unmatchedChain`),
 * honoring `matchMethods`, `pathPrefix`, and `matchPaths` without route-template regexes.
 */
export function appliesToRequest(mw: HttpMiddleware, method: string, path: string): boolean {
  const methods = mw.matchMethods;
  if (methods !== undefined && !methods.includes(method as HttpMethod)) {
    return false;
  }
  const mwPrefix = mw.pathPrefix;
  const hasPrefix = isNonEmptyString(mwPrefix);
  const matchPaths = mw.matchPaths;
  if (!hasPrefix && matchPaths === undefined) return true;
  const normPath = normalizePrefix(path);
  if (hasPrefix) {
    const norm = normalizePrefix(mwPrefix);
    if (norm !== "/" && normPath !== norm && !normPath.startsWith(`${norm}/`)) {
      return false;
    }
  }
  if (matchPaths === undefined) return true;
  if (matchPaths.length === 0) return false;
  return matchPaths.some((p) => normalizePrefix(p) === normPath);
}

/**
 * Extracts the URL pathname without allocating a `URL` object, using SIMD-backed `indexOf` checks.
 * Preserves authority-only URLs (e.g. `http://host?a=1` -> `/`), query/hash stripping, and relative paths.
 */
export function extractPathname(url: string): string {
  const len = url.length;
  if (len === 0) return "/";
  if (url.charCodeAt(0) !== 47) {
    let afterScheme = -1;
    if (url.startsWith("http://")) afterScheme = 7;
    else if (url.startsWith("https://")) afterScheme = 8;
    else {
      const scheme = url.indexOf("://");
      if (scheme !== -1) afterScheme = scheme + 3;
    }
    if (afterScheme !== -1) {
      const slash = url.indexOf("/", afterScheme);
      if (slash === -1) return "/";
      const q = url.indexOf("?", afterScheme);
      if (q !== -1 && q < slash) return "/";
      const h = url.indexOf("#", afterScheme);
      if (h !== -1 && h < slash) return "/";
      if (q === -1 && h === -1) return url.slice(slash);
      const end = q === -1 ? h : h === -1 ? q : q < h ? q : h;
      return url.slice(slash, end);
    }
  }
  const q = url.indexOf("?");
  const h = url.indexOf("#");
  if (q === -1 && h === -1) return url;
  const end = q === -1 ? h : h === -1 ? q : q < h ? q : h;
  return end === 0 ? "/" : url.slice(0, end);
}
