// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import type { TrustedProxiesOption } from "../server/types.ts";
import { isArray, isFunc, isNumber, isString } from "@sunxjs/core/internal";

export function parseContentLength(value: string): number | undefined {
  if (!value.length) return undefined;
  let n = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
    n = n * 10 + (c - 48);
  }
  return n;
}

export function parseQuery(url: string): URLSearchParams {
  const q = url.indexOf("?");
  if (q === -1) return new URLSearchParams();
  const h = url.indexOf("#");
  if (h !== -1 && h < q) return new URLSearchParams();
  return new URLSearchParams(h === -1 ? url.slice(q + 1) : url.slice(q + 1, h));
}

export type CompiledTrustedProxies =
  | { readonly kind: "none" }
  | { readonly kind: "all" }
  | { readonly kind: "hops"; readonly count: number }
  | { readonly kind: "set"; readonly ips: ReadonlySet<string> }
  | { readonly kind: "fn"; readonly check: (remoteAddress: string, request: Request) => boolean };

const TRUST_NONE: CompiledTrustedProxies = Object.freeze({ kind: "none" });
const TRUST_ALL: CompiledTrustedProxies = Object.freeze({ kind: "all" });

export function compileTrustedProxies(
  opt: TrustedProxiesOption | undefined,
): CompiledTrustedProxies {
  if (opt === undefined || opt === false) return TRUST_NONE;
  if (opt === true) return TRUST_ALL;
  if (isNumber(opt)) {
    if (!Number.isInteger(opt) || opt < 0) {
      throw new HttpDefinitionError("server.trustedProxies number must be a non-negative integer.");
    }
    return opt === 0 ? TRUST_NONE : Object.freeze({ kind: "hops", count: opt });
  }
  if (isArray(opt)) {
    const ips = new Set<string>();
    for (const item of opt) {
      if (!isString(item) || !item.trim()) {
        throw new HttpDefinitionError(
          "server.trustedProxies list must contain non-empty IP strings.",
        );
      }
      ips.add(item.trim());
    }
    return ips.size === 0 ? TRUST_NONE : Object.freeze({ kind: "set", ips });
  }
  if (isFunc(opt)) return Object.freeze({ kind: "fn", check: opt });
  throw new HttpDefinitionError(
    "server.trustedProxies must be a boolean, non-negative integer, IP list, or predicate.",
  );
}

function trustsAddress(
  trusted: Extract<CompiledTrustedProxies, { kind: "set" | "fn" }>,
  addr: string,
  request: Request,
): boolean {
  if (trusted.kind === "set") return trusted.ips.has(addr);
  try {
    return trusted.check(addr, request);
  } catch {
    return false;
  }
}

export function resolveClientIp(
  request: Request,
  direct: string | undefined,
  trusted: CompiledTrustedProxies | undefined,
): string | undefined {
  if (!trusted || trusted.kind === "none") return direct;
  const xff = request.headers.get("x-forwarded-for");
  if (!xff) return direct;
  if (trusted.kind === "all") {
    let start = 0;
    while (start < xff.length) {
      const comma = xff.indexOf(",", start);
      const addr = xff.slice(start, comma < 0 ? xff.length : comma).trim();
      if (addr) return addr;
      if (comma < 0) break;
      start = comma + 1;
    }
    return direct;
  }
  // Walk only as far as the trust boundary. Empty fields neither consume hops nor call a predicate.
  let end = xff.length;
  let leftmost: string | undefined;
  let remaining = trusted.kind === "hops" ? trusted.count : 0;
  while (end > 0) {
    const comma = xff.lastIndexOf(",", end - 1);
    const addr = xff.slice(comma + 1, end).trim();
    end = comma;
    if (!addr) continue;
    if (trusted.kind === "hops") {
      if (--remaining === 0) return addr;
    } else {
      if (
        leftmost === undefined &&
        (direct === undefined || !trustsAddress(trusted, direct, request))
      )
        return direct;
      if (!trustsAddress(trusted, addr, request)) return addr;
    }
    leftmost = addr;
  }
  return leftmost ?? direct;
}
