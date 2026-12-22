// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import type { TrustedProxiesOption } from "../server/types.ts";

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
  if (typeof opt === "number") {
    if (!Number.isInteger(opt) || opt < 0) {
      throw new HttpDefinitionError("server.trustedProxies number must be a non-negative integer.");
    }
    return opt === 0 ? TRUST_NONE : Object.freeze({ kind: "hops", count: opt });
  }
  if (Array.isArray(opt)) {
    const ips = new Set<string>();
    for (const item of opt) {
      if (typeof item !== "string" || !item.trim()) {
        throw new HttpDefinitionError(
          "server.trustedProxies list must contain non-empty IP strings.",
        );
      }
      ips.add(item.trim());
    }
    return ips.size === 0 ? TRUST_NONE : Object.freeze({ kind: "set", ips });
  }
  if (typeof opt === "function") return Object.freeze({ kind: "fn", check: opt });
  throw new HttpDefinitionError(
    "server.trustedProxies must be a boolean, non-negative integer, IP list, or predicate.",
  );
}

export function resolveClientIp(
  request: Request,
  direct: string | undefined,
  trusted: CompiledTrustedProxies | undefined,
): string | undefined {
  if (!trusted || trusted.kind === "none") return direct;
  const xff = request.headers.get("x-forwarded-for");
  if (!xff) return direct;
  const chain = xff
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!chain.length) return direct;
  if (trusted.kind === "all") return chain[0];
  if (trusted.kind === "hops") return chain[Math.max(0, chain.length - trusted.count)];
  if (direct === undefined) return undefined;
  const isTrusted = (addr: string): boolean => {
    if (trusted.kind === "set") return trusted.ips.has(addr);
    try {
      return trusted.check(addr, request);
    } catch {
      return false;
    }
  };
  if (!isTrusted(direct)) return direct;
  for (let i = chain.length - 1; i >= 0; i--) if (!isTrusted(chain[i]!)) return chain[i];
  return chain[0];
}
