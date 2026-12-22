// @sunxjs/transform-ignore
import { existsSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  BadRequestError,
  ForbiddenError,
  HttpDefinitionError,
  HttpError,
  NotFoundError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";

export type DotfilesPolicy = "ignore" | "deny" | "allow";

export interface StaticOptions {
  /** 磁盘静态资源根目录。 */
  readonly root: string;
  /** 挂载 URL 路径前缀（默认 `"/"`）。 */
  readonly prefix?: string;
  /** 目录默认索引文件名（默认 `"index.html"`；设为 `false` 禁用目录索引）。 */
  readonly index?: string | readonly string[] | false;
  /** 单页应用 History 路由回退（`true` 回退至根目录 `"index.html"`，或指定相对文件路径）。 */
  readonly spa?: boolean | string;
  /** 点文件（如 `.env`、`.git`）访问策略（默认 `"ignore"`）。 */
  readonly dotfiles?: DotfilesPolicy;
  /** 是否允许跟随符号链接（默认 `false`，拒绝一切符号链接以防越权逃逸）。 */
  readonly followSymlinks?: boolean;
  /** 是否输出弱 `ETag` 并响应 `If-None-Match` -> `304`（默认 `true`）。 */
  readonly etag?: boolean;
  /** 是否输出 `Last-Modified` 并响应 `If-Modified-Since` -> `304`（默认 `true`）。 */
  readonly lastModified?: boolean;
  /** `Cache-Control` `max-age` 秒数（默认 `0`）。 */
  readonly maxAge?: number;
  /** 是否在 `maxAge > 0` 时附加 `immutable` 指令（默认 `false`）。 */
  readonly immutable?: boolean;
  /** 自定义 `Cache-Control` 字符串或按相对路径动态计算的回调。 */
  readonly cacheControl?: string | ((relPath: string, ctx: HttpContext) => string | undefined);
  /** 附加到所有静态响应的自定义响应头。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 未命中文件时是否继续执行下游中间件/路由（默认 `true`；`false` 时直接抛出 `404`/`405`）。 */
  readonly fallthrough?: boolean;
}

const ALLOWED_KEYS = [
  "root",
  "prefix",
  "index",
  "spa",
  "dotfiles",
  "followSymlinks",
  "etag",
  "lastModified",
  "maxAge",
  "immutable",
  "cacheControl",
  "headers",
  "fallthrough",
] as const;

const IS_WIN = process.platform === "win32";

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("serveStatic options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`serveStatic: unknown option "${key}".`);
    }
  }
}

function normalizeUrlPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.endsWith("/") ? withLead.slice(0, -1) : withLead;
}

function isInsideRoot(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith("..\\") || rel.startsWith("../") || isAbsolute(rel)) {
    return false;
  }
  return true;
}

function sameRealPath(a: string, b: string): boolean {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const stripWeak = (t: string): string => {
  const s = t.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
};

function matchesINM(header: string, tag: string): boolean {
  const t = header.trim();
  if (t === "*") return true;
  const target = stripWeak(tag);
  let start = 0;
  while (start < t.length) {
    let comma = t.indexOf(",", start);
    if (comma === -1) comma = t.length;
    if (stripWeak(t.slice(start, comma)) === target) return true;
    start = comma + 1;
  }
  return false;
}

type RangeParseResult =
  | { readonly kind: "ignore" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly start: number; readonly end: number };

function parseSingleByteRange(raw: string, size: number): RangeParseResult {
  if (!raw.startsWith("bytes=")) return { kind: "ignore" };
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(",")) return { kind: "ignore" };
  const dash = spec.indexOf("-");
  if (dash === -1) return { kind: "invalid" };
  if (size === 0) return { kind: "invalid" };

  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();
  if (!left && !right) return { kind: "invalid" };

  if (!left) {
    if (!/^\d+$/.test(right)) return { kind: "invalid" };
    const suffix = Number(right);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    const start = suffix >= size ? 0 : size - suffix;
    return { kind: "ok", start, end: size - 1 };
  }

  if (!/^\d+$/.test(left)) return { kind: "invalid" };
  const start = Number(left);
  if (!Number.isSafeInteger(start) || start >= size) return { kind: "invalid" };
  if (!right) return { kind: "ok", start, end: size - 1 };

  if (!/^\d+$/.test(right)) return { kind: "invalid" };
  const parsedEnd = Number(right);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { kind: "invalid" };
  return { kind: "ok", start, end: parsedEnd >= size ? size - 1 : parsedEnd };
}

function ifRangeAllows(
  ifRange: string,
  tag: string | undefined,
  mtimeUtc: string | undefined,
  mtimeSec: number,
): boolean {
  const trimmed = ifRange.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    // RFC 9110 §13.1.5: If-Range requires strong ETag comparison
    if (!tag || trimmed.startsWith("W/") || trimmed.startsWith("w/") || tag.startsWith("W/")) {
      return false;
    }
    return trimmed === tag;
  }
  if (!mtimeUtc) return false;
  if (trimmed === mtimeUtc) return true;
  const parsed = Date.parse(trimmed);
  return !Number.isNaN(parsed) && Math.floor(parsed / 1000) === mtimeSec;
}

/**
 * 通过 `Bun.file()` 直接从磁盘提供静态文件与单页应用（操作系统级零拷贝 `sendfile`，零 JS 缓冲区复制）。
 * 标记 `sync: true`，命中或透传均保留零 `Promise` 同步快速路径。
 */
export function serveStatic(options: StaticOptions): HttpMiddleware {
  assertOptionKeys(options);
  if (typeof options.root !== "string" || !options.root.trim()) {
    throw new HttpDefinitionError("serveStatic root must be a non-empty directory path.");
  }
  const resolvedRoot = resolve(options.root);
  let cachedRealRoot: string | undefined = existsSync(resolvedRoot)
    ? realpathSync(resolvedRoot)
    : undefined;

  const prefix = normalizeUrlPrefix(options.prefix ?? "/");
  const indexList: readonly string[] =
    options.index === false
      ? []
      : options.index === undefined
        ? ["index.html"]
        : typeof options.index === "string"
          ? [options.index]
          : options.index;
  for (const idx of indexList) {
    if (
      typeof idx !== "string" ||
      !idx ||
      idx.includes("/") ||
      idx.includes("\\") ||
      idx === ".."
    ) {
      throw new HttpDefinitionError("serveStatic index entries must be plain filenames.");
    }
  }

  let spaFallbackRel: string | undefined;
  if (options.spa === true) {
    spaFallbackRel = indexList[0] ?? "index.html";
  } else if (typeof options.spa === "string") {
    const clean = options.spa.trim().replace(/^\/+/, "");
    if (!clean || clean.includes("\\") || clean.includes("\0")) {
      throw new HttpDefinitionError("serveStatic spa path must be a valid relative file path.");
    }
    spaFallbackRel = clean;
  } else if (options.spa !== undefined && options.spa !== false) {
    throw new HttpDefinitionError("serveStatic spa must be a boolean or relative file path.");
  }

  const dotfiles = options.dotfiles ?? "ignore";
  if (dotfiles !== "ignore" && dotfiles !== "deny" && dotfiles !== "allow") {
    throw new HttpDefinitionError('serveStatic dotfiles must be "ignore", "deny", or "allow".');
  }
  const followSymlinks = options.followSymlinks === true;
  const useEtag = options.etag !== false;
  const useLastModified = options.lastModified !== false;
  const maxAge = options.maxAge ?? 0;
  if (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge < 0) {
    throw new HttpDefinitionError("serveStatic maxAge must be a non-negative number.");
  }
  const immutable = options.immutable === true;
  const defaultCacheControl =
    typeof options.cacheControl === "string"
      ? options.cacheControl
      : maxAge > 0
        ? `public, max-age=${Math.floor(maxAge)}${immutable ? ", immutable" : ""}`
        : "public, max-age=0";
  const cacheControlFn =
    typeof options.cacheControl === "function" ? options.cacheControl : undefined;
  if (
    options.cacheControl !== undefined &&
    typeof options.cacheControl !== "string" &&
    typeof options.cacheControl !== "function"
  ) {
    throw new HttpDefinitionError("serveStatic cacheControl must be a string or function.");
  }
  const extraHeaders = options.headers ? Object.entries(options.headers) : undefined;
  const fallthrough = options.fallthrough !== false;

  const getRealRoot = (): string => {
    if (cachedRealRoot !== undefined) return cachedRealRoot;
    if (existsSync(resolvedRoot)) {
      cachedRealRoot = realpathSync(resolvedRoot);
      return cachedRealRoot;
    }
    return resolvedRoot;
  };

  const resolveValidatedFile = (
    baseRoot: string,
    candidatePath: string,
  ): { readonly fullPath: string; readonly stat: Stats } | undefined => {
    if (!isInsideRoot(baseRoot, candidatePath)) return undefined;
    const st = statSync(candidatePath, { throwIfNoEntry: false });
    if (!st) return undefined;
    if (st.isDirectory()) {
      for (let i = 0; i < indexList.length; i++) {
        const idxCandidate = join(candidatePath, indexList[i]!);
        const idxStat = statSync(idxCandidate, { throwIfNoEntry: false });
        if (idxStat?.isFile()) {
          return verifySymlink(baseRoot, idxCandidate, idxStat);
        }
      }
      return undefined;
    }
    if (!st.isFile()) return undefined;
    return verifySymlink(baseRoot, candidatePath, st);
  };

  const verifySymlink = (
    baseRoot: string,
    filePath: string,
    st: Stats,
  ): { readonly fullPath: string; readonly stat: Stats } | undefined => {
    if (followSymlinks) return { fullPath: filePath, stat: st };
    let realTarget: string;
    try {
      realTarget = realpathSync(filePath);
    } catch {
      return undefined;
    }
    if (!isInsideRoot(baseRoot, realTarget) || !sameRealPath(realTarget, filePath)) {
      return undefined;
    }
    return { fullPath: realTarget, stat: st };
  };

  return {
    name: "sunx:http-static",
    sync: true,
    ...(prefix !== "/" ? { pathPrefix: prefix } : {}),
    ...(fallthrough ? { matchMethods: ["GET", "HEAD"] as const } : {}),
    handle(ctx, next) {
      const method = ctx.method;
      const reqPath = ctx.path;
      if (prefix !== "/") {
        if (reqPath !== prefix && !reqPath.startsWith(`${prefix}/`)) {
          return (next as HttpSyncNext)();
        }
      }

      if (method !== "GET" && method !== "HEAD") {
        if (fallthrough) return (next as HttpSyncNext)();
        return new Response(null, {
          status: 405,
          headers: { allow: "GET, HEAD" },
        });
      }

      const rawSubPath = prefix === "/" ? reqPath : reqPath.slice(prefix.length) || "/";
      if (rawSubPath.includes("\0") || rawSubPath.includes("\\")) {
        throw new BadRequestError("Invalid static asset path.");
      }

      let decoded: string;
      try {
        decoded = rawSubPath.includes("%") ? decodeURIComponent(rawSubPath) : rawSubPath;
      } catch {
        throw new BadRequestError("Malformed URL percent-encoding.");
      }
      if (decoded.includes("\0") || decoded.includes("\\")) {
        throw new BadRequestError("Invalid static asset path.");
      }

      // Inspect segments for traversal (`..`) and dotfile policy
      const segments = decoded.split("/");
      let depth = 0;
      let hasDotfile = false;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        if (seg === "" || seg === ".") continue;
        if (seg === "..") {
          depth--;
          if (depth < 0) {
            if (fallthrough) return (next as HttpSyncNext)();
            throw new NotFoundError("Not Found");
          }
          continue;
        }
        depth++;
        if (seg.charCodeAt(0) === 46) hasDotfile = true;
      }

      if (hasDotfile) {
        if (dotfiles === "deny") throw new ForbiddenError("Access to dotfiles is forbidden.");
        if (dotfiles === "ignore") {
          if (fallthrough) return (next as HttpSyncNext)();
          throw new NotFoundError("Not Found");
        }
      }

      const baseRoot = getRealRoot();
      const relClean = decoded.replace(/^\/+/, "");
      const targetCandidate = resolve(baseRoot, relClean || ".");
      let hit = resolveValidatedFile(baseRoot, targetCandidate);
      let servedRelPath = relClean;

      const isMatchedApiRoute =
        fallthrough &&
        ctx.route !== undefined &&
        ctx.route.path !== "" &&
        !ctx.route.path.endsWith("*");

      if (hit === undefined && spaFallbackRel !== undefined && !isMatchedApiRoute) {
        const lastSlash = decoded.lastIndexOf("/");
        const lastSeg = lastSlash === -1 ? decoded : decoded.slice(lastSlash + 1);
        if (!lastSeg.includes(".")) {
          const spaCandidate = resolve(baseRoot, spaFallbackRel);
          hit = resolveValidatedFile(baseRoot, spaCandidate);
          if (hit !== undefined) servedRelPath = spaFallbackRel;
        }
      }

      if (hit === undefined) {
        if (fallthrough) return (next as HttpSyncNext)();
        throw new NotFoundError("Not Found");
      }

      const { fullPath, stat } = hit;
      const size = stat.size;
      const mtimeMs = Math.trunc(stat.mtimeMs);
      const mtimeSec = Math.floor(mtimeMs / 1000);
      const tag = useEtag ? `W/"${size.toString(16)}-${mtimeMs.toString(16)}"` : undefined;
      const mtimeUtc = useLastModified ? new Date(mtimeMs).toUTCString() : undefined;
      const cc = cacheControlFn ? cacheControlFn(servedRelPath, ctx) : defaultCacheControl;

      const headers = new Headers();
      if (extraHeaders !== undefined) {
        for (let i = 0; i < extraHeaders.length; i++) {
          const [k, v] = extraHeaders[i]!;
          headers.set(k, v);
        }
      }
      if (cc) headers.set("cache-control", cc);
      if (tag !== undefined) headers.set("etag", tag);
      if (mtimeUtc !== undefined) headers.set("last-modified", mtimeUtc);
      headers.set("accept-ranges", "bytes");

      // Conditional 304 checks (RFC 9110 §13.1.2 / §13.1.3)
      const inm = ctx.headers.get("if-none-match");
      if (inm !== null) {
        if (tag !== undefined && matchesINM(inm, tag)) {
          return new Response(null, { status: 304, headers });
        }
      } else if (mtimeUtc !== undefined) {
        const ims = ctx.headers.get("if-modified-since");
        if (ims !== null) {
          const parsedIms = Date.parse(ims);
          if (!Number.isNaN(parsedIms) && mtimeSec <= Math.floor(parsedIms / 1000)) {
            return new Response(null, { status: 304, headers });
          }
        }
      }

      const file = Bun.file(fullPath);
      if (!headers.has("content-type")) {
        headers.set("content-type", file.type || "application/octet-stream");
      }

      if (method === "HEAD") {
        headers.set("content-length", String(size));
        return new Response(null, { status: 200, headers });
      }

      const rangeHeader = ctx.headers.get("range");
      if (rangeHeader !== null) {
        const ifRange = ctx.headers.get("if-range");
        if (ifRange === null || ifRangeAllows(ifRange, tag, mtimeUtc, mtimeSec)) {
          const parsed = parseSingleByteRange(rangeHeader, size);
          if (parsed.kind === "invalid") {
            headers.set("content-range", `bytes */${size}`);
            throw new HttpError(416, "Range Not Satisfiable", { headers });
          }
          if (parsed.kind === "ok") {
            headers.set("content-range", `bytes ${parsed.start}-${parsed.end}/${size}`);
            headers.set("content-length", String(parsed.end - parsed.start + 1));
            return new Response(file.slice(parsed.start, parsed.end + 1), {
              status: 206,
              headers,
            });
          }
        }
      }

      headers.set("content-length", String(size));
      return new Response(file, { status: 200, headers });
    },
  };
}

/** `serveStatic` 的同义别名。 */
export const staticFiles = serveStatic;
