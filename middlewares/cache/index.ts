// @sunxjs/transform-ignore
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";
import type { ResponseCacheEntry, ResponseCacheStore, HttpCacheOptions } from "./src/contracts.ts";
import { assertKeys } from "./src/options.ts";
import { MemoryResponseCacheStore } from "./src/stores/memory.ts";
import { SqliteResponseCacheStore } from "./src/stores/sqlite.ts";
import { parseCacheControl } from "./src/cache-control.ts";
import { computeWeakEtag } from "./src/etag.ts";
import { buildDefaultKey } from "./src/cache-key.ts";
import { mutateHeader, buildCachedResponse, serializeCacheHeaders } from "./src/response.ts";
import { readBodyWithinLimit } from "./src/body.ts";

export type {
  CacheHitStatus,
  MemoryResponseCacheStoreOptions,
  ResponseCacheEntry,
  ResponseCacheStore,
  SqliteCacheStoreOptions,
  HttpCacheOptions,
  CacheOptions,
} from "./src/contracts.ts";
export { MemoryResponseCacheStore } from "./src/stores/memory.ts";
export { SqliteResponseCacheStore } from "./src/stores/sqlite.ts";

const ALLOWED_KEYS = [
  "ttl",
  "swr",
  "maxBytes",
  "maxTotalBytes",
  "maxEntries",
  "vary",
  "keyGenerator",
  "statuses",
  "respectCacheControl",
  "emitCacheControl",
  "cacheAuthenticated",
  "cacheSetCookie",
  "cacheHeader",
  "store",
  "sqlite",
  "skip",
  "now",
] as const;

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

type FlightOutcome =
  { readonly kind: "cached"; readonly entry: ResponseCacheEntry } | { readonly kind: "bypass" };

interface DeferrableContext {
  deferDispose?(): void;
  dispose?(): Promise<void> | undefined;
  hasPendingCookies?(): boolean;
}

/**
 * 采用 `stale-while-revalidate`（过期后秒回 + 后台异步单飞刷新）策略的 HTTP 响应缓存中间件：
 * - 自动为可缓存响应生成 SHA-256 弱 `ETag` 并处理 `If-None-Match` → `304 Not Modified`
 * - 内置 `single-flight` 并发归并（冷启动与缓存击穿时 N 个并发请求仅回源 1 次）
 * - 支持内存 LRU（`MemoryResponseCacheStore`）与基于原生 `bun:sqlite` 的持久化存储（`SqliteResponseCacheStore`）
 * - 标记 `sync: true`：非 `GET`/`HEAD` 请求及同步存储的 `HIT` / `STALE` / `304` 响应全程零 `Promise` 开销
 */
export function cache(options: HttpCacheOptions = {}): HttpMiddleware<true> {
  assertKeys(options, ALLOWED_KEYS, "cache");

  const ttl = options.ttl ?? 60_000;
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) {
    throw new HttpDefinitionError("cache ttl must be a non-negative finite number.");
  }
  const swr = options.swr ?? 60_000;
  if (typeof swr !== "number" || !Number.isFinite(swr) || swr < 0) {
    throw new HttpDefinitionError("cache swr must be a non-negative finite number.");
  }
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("cache maxBytes must be a positive integer.");
  }
  const maxTotalBytes = options.maxTotalBytes;
  if (maxTotalBytes !== undefined && (!Number.isInteger(maxTotalBytes) || maxTotalBytes <= 0)) {
    throw new HttpDefinitionError("cache maxTotalBytes must be a positive integer.");
  }
  const maxEntries = options.maxEntries ?? 1_000;
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new HttpDefinitionError("cache maxEntries must be a positive integer.");
  }
  if (options.store !== undefined && options.sqlite !== undefined) {
    throw new HttpDefinitionError('cache cannot specify both "store" and "sqlite" options.');
  }

  const varyHeaders: string[] = [];
  if (options.vary !== undefined) {
    if (!Array.isArray(options.vary)) {
      throw new HttpDefinitionError("cache vary must be an array of header names.");
    }
    for (let i = 0; i < options.vary.length; i++) {
      const h = options.vary[i];
      if (typeof h !== "string" || !h.trim()) {
        throw new HttpDefinitionError("cache vary header names must be non-empty strings.");
      }
      const lower = h.trim().toLowerCase();
      if (!varyHeaders.includes(lower)) varyHeaders.push(lower);
    }
  }

  const keyGenerator = options.keyGenerator;
  if (keyGenerator !== undefined && typeof keyGenerator !== "function") {
    throw new HttpDefinitionError("cache keyGenerator must be a function.");
  }

  const rawStatuses = options.statuses ?? [200];
  if (!Array.isArray(rawStatuses) || rawStatuses.length === 0) {
    throw new HttpDefinitionError("cache statuses must be a non-empty array of HTTP status codes.");
  }
  const allowedStatuses = new Set<number>();
  for (let i = 0; i < rawStatuses.length; i++) {
    const code = rawStatuses[i]!;
    if (!Number.isInteger(code) || code < 200 || code >= 600) {
      throw new HttpDefinitionError(`cache statuses contains invalid HTTP status code "${code}".`);
    }
    allowedStatuses.add(code);
  }

  const respectCacheControl = options.respectCacheControl !== false;
  const emitCacheControl = options.emitCacheControl !== false;
  const cacheAuthenticated = options.cacheAuthenticated === true;
  const cacheSetCookie = options.cacheSetCookie === true;

  let cacheHeader: string | false = "x-cache";
  if (options.cacheHeader === false) {
    cacheHeader = false;
  } else if (options.cacheHeader !== undefined) {
    if (typeof options.cacheHeader !== "string" || !options.cacheHeader.trim()) {
      throw new HttpDefinitionError('cache cacheHeader must be a non-empty string or "false".');
    }
    cacheHeader = options.cacheHeader.trim().toLowerCase();
  }

  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("cache skip must be a function.");
  }
  const nowFn = options.now ?? Date.now;
  if (typeof nowFn !== "function") {
    throw new HttpDefinitionError("cache now must be a function.");
  }

  const store: ResponseCacheStore =
    options.store ??
    (options.sqlite !== undefined
      ? typeof options.sqlite === "string"
        ? new SqliteResponseCacheStore({ path: options.sqlite, maxEntries })
        : new SqliteResponseCacheStore({ maxEntries, ...options.sqlite })
      : new MemoryResponseCacheStore({ maxEntries, maxTotalBytes }));

  const storeMaxTotalBytes =
    store instanceof MemoryResponseCacheStore ? store.maxTotalBytes : undefined;
  const effectiveMaxBytes =
    storeMaxTotalBytes !== undefined ? Math.min(maxBytes, storeMaxTotalBytes) : maxBytes;

  const inflight = new Map<string, Promise<FlightOutcome>>();

  const buildSynthesizedCacheControl = (effTtl: number, effSwr: number): string | undefined => {
    if (!emitCacheControl) return undefined;
    const maxAgeSec = Math.max(0, Math.floor(effTtl / 1_000));
    const swrSec = Math.max(0, Math.floor(effSwr / 1_000));
    return swrSec > 0
      ? `public, max-age=${maxAgeSec}, stale-while-revalidate=${swrSec}`
      : `public, max-age=${maxAgeSec}`;
  };

  const evaluateCacheability = (
    res: Response,
    ctx: HttpContext,
  ):
    | { readonly cacheable: false }
    | { readonly cacheable: true; readonly effTtl: number; readonly effSwr: number } => {
    if (!allowedStatuses.has(res.status) || res.status === 204) {
      return { cacheable: false };
    }
    const ct = res.headers.get("content-type");
    if (ct !== null && ct.toLowerCase().startsWith("text/event-stream")) {
      return { cacheable: false };
    }
    if (
      !cacheSetCookie &&
      (res.headers.getSetCookie().length > 0 ||
        (ctx as unknown as DeferrableContext).hasPendingCookies?.() === true)
    ) {
      return { cacheable: false };
    }
    const cl = res.headers.get("content-length");
    if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > effectiveMaxBytes) {
      return { cacheable: false };
    }

    let effTtl = ttl;
    let effSwr = swr;
    if (respectCacheControl) {
      const cc = parseCacheControl(res.headers.get("cache-control"));
      if (cc.noStore || cc.isPrivate) return { cacheable: false };
      if (cc.noCache) {
        effTtl = 0;
      } else if (cc.sMaxAge !== undefined) {
        effTtl = cc.sMaxAge;
      } else if (cc.maxAge !== undefined) {
        effTtl = cc.maxAge;
      }
      if (cc.swr !== undefined) effSwr = cc.swr;
    }

    if (effTtl <= 0 && effSwr <= 0) {
      return { cacheable: false };
    }
    return { cacheable: true, effTtl, effSwr };
  };

  const captureAndStore = async (
    key: string,
    res: Response,
    effTtl: number,
    effSwr: number,
  ): Promise<
    | { readonly stored: true; readonly entry: ResponseCacheEntry }
    | { readonly stored: false; readonly passthroughResponse: Response }
  > => {
    const readResult = await readBodyWithinLimit(res.body, effectiveMaxBytes);
    if (readResult.overflow) {
      const bypassHeaders = new Headers(res.headers);
      if (cacheHeader !== false) bypassHeaders.set(cacheHeader, "BYPASS");
      return {
        stored: false,
        passthroughResponse: new Response(readResult.stream, {
          status: res.status,
          statusText: res.statusText,
          headers: bypassHeaders,
        }),
      };
    }

    const storedAt = nowFn();
    const etag = res.headers.get("etag") ?? computeWeakEtag(readResult.bytes);
    const synthesizedCc = buildSynthesizedCacheControl(effTtl, effSwr);
    const entry: ResponseCacheEntry = {
      status: res.status,
      statusText: res.statusText,
      headers: serializeCacheHeaders(res.headers, etag, cacheHeader, synthesizedCc),
      body: readResult.bytes,
      etag,
      storedAt,
      freshUntil: storedAt + effTtl,
      staleUntil: storedAt + effTtl + effSwr,
    };
    await store.set(key, entry);
    return { stored: true, entry };
  };

  const triggerBackgroundRevalidation = (
    key: string,
    staleEntry: ResponseCacheEntry,
    ctx: HttpContext,
    proceed: HttpSyncNext,
  ): void => {
    const deferrable = ctx as unknown as DeferrableContext;
    deferrable.deferDispose?.();

    const task: Promise<FlightOutcome> = (async (): Promise<FlightOutcome> => {
      try {
        const res = await proceed();
        // RFC 9111 §4.3.4: upstream 304 freshens the existing stale entry timestamps
        if (res.status === 304) {
          const cc = respectCacheControl
            ? parseCacheControl(res.headers.get("cache-control"))
            : undefined;
          const effTtl = cc?.sMaxAge ?? cc?.maxAge ?? ttl;
          const effSwr = cc?.swr ?? swr;
          const storedAt = nowFn();
          const freshened: ResponseCacheEntry = {
            ...staleEntry,
            storedAt,
            freshUntil: storedAt + effTtl,
            staleUntil: storedAt + effTtl + effSwr,
          };
          await store.set(key, freshened);
          return { kind: "cached", entry: freshened };
        }

        const verdict = evaluateCacheability(res, ctx);
        if (!verdict.cacheable) {
          void res.body?.cancel().catch(() => undefined);
          return { kind: "bypass" };
        }
        const captured = await captureAndStore(key, res, verdict.effTtl, verdict.effSwr);
        if (!captured.stored) {
          void captured.passthroughResponse.body?.cancel().catch(() => undefined);
          return { kind: "bypass" };
        }
        return { kind: "cached", entry: captured.entry };
      } catch {
        return { kind: "bypass" };
      } finally {
        inflight.delete(key);
        try {
          const disposal = deferrable.dispose?.();
          if (disposal) void disposal.catch(() => undefined);
        } catch {
          /* isolate background scope disposal error */
        }
      }
    })();

    inflight.set(key, task);
  };

  const joinFlight = async (
    flight: Promise<FlightOutcome>,
    ctx: HttpContext,
    proceed: HttpSyncNext,
  ): Promise<Response> => {
    const outcome = await flight;
    if (outcome.kind === "cached") {
      return buildCachedResponse(
        outcome.entry,
        ctx.method,
        ctx.headers.get("if-none-match"),
        nowFn(),
        "HIT",
        cacheHeader,
      );
    }
    const own = await proceed();
    return mutateHeader(own, cacheHeader, "BYPASS");
  };

  const runLeaderMiss = (
    key: string,
    ctx: HttpContext,
    proceed: HttpSyncNext,
  ): Promise<Response> => {
    let resolveFlight!: (outcome: FlightOutcome) => void;
    const flight = new Promise<FlightOutcome>((resolve) => {
      resolveFlight = resolve;
    });
    inflight.set(key, flight);

    return (async (): Promise<Response> => {
      let settled = false;
      const finishFlight = (outcome: FlightOutcome): void => {
        if (!settled) {
          settled = true;
          inflight.delete(key);
          resolveFlight(outcome);
        }
      };

      try {
        const res = await proceed();
        const verdict = evaluateCacheability(res, ctx);
        if (!verdict.cacheable) {
          finishFlight({ kind: "bypass" });
          return mutateHeader(res, cacheHeader, "BYPASS");
        }
        const captured = await captureAndStore(key, res, verdict.effTtl, verdict.effSwr);
        if (!captured.stored) {
          finishFlight({ kind: "bypass" });
          return captured.passthroughResponse;
        }
        finishFlight({ kind: "cached", entry: captured.entry });
        return buildCachedResponse(
          captured.entry,
          ctx.method,
          ctx.headers.get("if-none-match"),
          captured.entry.storedAt,
          "MISS",
          cacheHeader,
        );
      } catch (err) {
        finishFlight({ kind: "bypass" });
        throw err;
      }
    })();
  };

  const handleLookupResult = (
    key: string,
    entry: ResponseCacheEntry | undefined,
    ctx: HttpContext,
    proceed: HttpSyncNext,
  ): Response | Promise<Response> => {
    if (entry !== undefined) {
      const now = nowFn();
      if (now < entry.freshUntil) {
        return buildCachedResponse(
          entry,
          ctx.method,
          ctx.headers.get("if-none-match"),
          now,
          "HIT",
          cacheHeader,
        );
      }
      if (now < entry.staleUntil) {
        if (ctx.method === "GET" && !inflight.has(key)) {
          triggerBackgroundRevalidation(key, entry, ctx, proceed);
        }
        return buildCachedResponse(
          entry,
          ctx.method,
          ctx.headers.get("if-none-match"),
          now,
          "STALE",
          cacheHeader,
        );
      }
    }

    const existingFlight = inflight.get(key);
    if (existingFlight !== undefined) {
      return joinFlight(existingFlight, ctx, proceed);
    }

    if (ctx.method !== "GET") {
      const headOut = proceed();
      return headOut instanceof Response
        ? mutateHeader(headOut, cacheHeader, "BYPASS")
        : headOut.then((r) => mutateHeader(r, cacheHeader, "BYPASS"));
    }

    return runLeaderMiss(key, ctx, proceed);
  };

  return {
    name: "sunx:http-cache",
    sync: true,
    handle(ctx, next) {
      if ((ctx.method !== "GET" && ctx.method !== "HEAD") || skip?.(ctx)) {
        return next();
      }
      if (!cacheAuthenticated && ctx.headers.has("authorization")) {
        const out = next();
        return out instanceof Response
          ? mutateHeader(out, cacheHeader, "BYPASS")
          : out.then((r) => mutateHeader(r, cacheHeader, "BYPASS"));
      }

      const key = keyGenerator ? keyGenerator(ctx) : buildDefaultKey(ctx, varyHeaders);
      const lookedUp = store.get(key);
      if (isThenable(lookedUp)) {
        return Promise.resolve(lookedUp).then((entry) => handleLookupResult(key, entry, ctx, next));
      }
      return handleLookupResult(key, lookedUp, ctx, next);
    },
  };
}

export { cache as httpCache };
