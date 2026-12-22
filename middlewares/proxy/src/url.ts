// @sunxjs/transform-ignore
import { ForbiddenError, HttpDefinitionError } from "@sunxjs/http";

export function normalizePrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.endsWith("/") ? withLead.slice(0, -1) : withLead;
}

export function parseHttpUrl(input: string | URL, label: string, startup: boolean): URL {
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(String(input).trim());
  } catch {
    throw startup
      ? new HttpDefinitionError(`${label} must be a valid absolute http:// or https:// URL.`)
      : new ForbiddenError(`${label} is not a valid upstream URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw startup
      ? new HttpDefinitionError(`${label} protocol must be "http:" or "https:".`)
      : new ForbiddenError("Upstream protocol must be http: or https:.");
  }
  if (parsed.username || parsed.password) {
    throw startup
      ? new HttpDefinitionError(`${label} must not embed URL credentials.`)
      : new ForbiddenError("Upstream URL must not contain embedded credentials.");
  }
  return parsed;
}

export function normalizeOriginEntry(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HttpDefinitionError(
      "proxy allowedOrigins entries must be non-empty URL/origin strings.",
    );
  }
  const u = parseHttpUrl(raw, "proxy allowedOrigins entry", true);
  if (u.pathname !== "/" || u.search || u.hash) {
    throw new HttpDefinitionError(
      `proxy allowedOrigins entry "${raw}" must be a bare origin (scheme://host[:port]) without path or query.`,
    );
  }
  return u.origin;
}

export function extractRawSearch(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return "";
  const h = url.indexOf("#", q);
  return h === -1 ? url.slice(q) : url.slice(q, h);
}

export function extractRequestOriginMeta(
  reqUrl: string,
  hostHeader: string | null,
): {
  readonly proto: "http" | "https";
  readonly host: string;
  readonly port: string;
} {
  const isHttps = reqUrl.startsWith("https:");
  const proto = isHttps ? "https" : "http";
  let host = hostHeader?.trim() || "";
  if (!host) {
    const schemeEnd = reqUrl.indexOf("://");
    if (schemeEnd !== -1) {
      const start = schemeEnd + 3;
      const slash = reqUrl.indexOf("/", start);
      const q = reqUrl.indexOf("?", start);
      const end =
        slash === -1 ? (q === -1 ? reqUrl.length : q) : q === -1 ? slash : Math.min(slash, q);
      host = reqUrl.slice(start, end);
    }
  }

  let port = isHttps ? "443" : "80";
  if (host.startsWith("[")) {
    const closeBracket = host.indexOf("]");
    if (closeBracket !== -1 && host.charCodeAt(closeBracket + 1) === 58) {
      const p = host.slice(closeBracket + 2);
      if (p) port = p;
    }
  } else {
    const colon = host.indexOf(":");
    if (colon !== -1) {
      const p = host.slice(colon + 1);
      if (p) port = p;
    }
  }
  return { proto, host, port };
}

export function joinProxyPath(basePath: string, subPath: string): string {
  const cleanBase =
    basePath === "/" ? "" : basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  // Collapse leading `//` so upstream path can never be misinterpreted as scheme-relative authority
  let i = 0;
  while (i < cleanSub.length && cleanSub.charCodeAt(i) === 47) i++;
  const normalizedSub = i <= 1 ? cleanSub : `/${cleanSub.slice(i)}`;
  const combined = `${cleanBase}${normalizedSub}`;
  return combined || "/";
}

export function rewriteUpstreamLocation(
  location: string,
  upstreamOrigin: string,
  upstreamBasePath: string,
  clientProto: string,
  clientHost: string,
  mountPrefix: string,
  strippedPrefix: boolean,
): string {
  if (!clientHost || !location.startsWith(upstreamOrigin)) return location;
  const rest = location.slice(upstreamOrigin.length);
  if (rest !== "" && !rest.startsWith("/") && !rest.startsWith("?") && !rest.startsWith("#")) {
    return location;
  }
  let mappedPath = rest || "/";
  const cleanUpstreamBase =
    upstreamBasePath !== "/" && upstreamBasePath.endsWith("/")
      ? upstreamBasePath.slice(0, -1)
      : upstreamBasePath;
  if (
    cleanUpstreamBase &&
    cleanUpstreamBase !== "/" &&
    (mappedPath === cleanUpstreamBase || mappedPath.startsWith(`${cleanUpstreamBase}/`))
  ) {
    mappedPath = mappedPath.slice(cleanUpstreamBase.length) || "/";
  }
  if (strippedPrefix && mountPrefix !== "/") {
    mappedPath = mappedPath === "/" ? mountPrefix : `${mountPrefix}${mappedPath}`;
  }
  return `${clientProto}://${clientHost}${mappedPath}`;
}
