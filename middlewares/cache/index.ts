// @sunxjs/transform-ignore
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type HttpSyncNext,
} from "@sunxjs/http";

export type CacheHitStatus = "HIT" | "MISS" | "STALE" | "BYPASS";

export interface ResponseCacheEntry {
  readonly status: number;
  readonly statusText: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: Uint8Array;
  readonly etag: string;
  readonly storedAt: number;
  readonly freshUntil: number;
  readonly staleUntil: number;
}

export interface ResponseCacheStore {
  get(key: string): ResponseCacheEntry | undefined | Promise<ResponseCacheEntry | undefined>;
  set(key: string, entry: ResponseCacheEntry): void | Promise<void>;
  delete(key: string): boolean | Promise<boolean>;
  clear?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface SqliteCacheStoreOptions {
  /** SQLite 数据库文件路径（默认 `":memory:"`；传入文件路径时自动创建父目录）。 */
  readonly path?: string;
  /** 缓存表名（默认 `"sunx_http_cache"`，仅允许字母、数字与下划线）。 */
  readonly tableName?: string;
  /** 最大持久化条目数（默认 `1_000`，超出时优先清理已过期条目再按最早写入淘汰）。 */
  readonly maxEntries?: number;
  /** 文件模式下是否启用 `WAL` 日志模式（默认 `true`）。 */
  readonly wal?: boolean;
  /** SQLite 锁等待超时毫秒数（默认 `5_000`）。 */
  readonly busyTimeoutMs?: number;
}

export interface HttpCacheOptions {
  /** 默认新鲜期毫秒数（默认 `60_000`，即 60 秒；当上游响应含 `s-maxage`/`max-age` 且开启 `respectCacheControl` 时以上游为准）。 */
  readonly ttlMs?: number;
  /** 默认 `stale-while-revalidate` 宽限窗口毫秒数（默认 `60_000`；设为 `0` 禁用过期秒回）。 */
  readonly swrMs?: number;
  /** 允许缓存的最大响应体字节数（默认 `5 MiB`，超出则零截断流式透传并标记 `BYPASS`）。 */
  readonly maxBytes?: number;
  /** 默认存储的最大缓存条目数（默认 `1_000`）。 */
  readonly maxEntries?: number;
  /** 参与缓存键计算的额外请求头列表（如 `["accept-language", "accept-encoding"]`）。 */
  readonly vary?: readonly string[];
  /** 自定义缓存键生成函数（默认提取请求路径 + 查询串 + `vary` 请求头指纹）。 */
  readonly keyGenerator?: (ctx: HttpContext) => string;
  /** 允许写入缓存的 HTTP 响应状态码列表（默认 `[200]`）。 */
  readonly statuses?: readonly number[];
  /** 是否遵循上游响应的 `Cache-Control`（`no-store`、`private`、`no-cache`、`s-maxage`、`max-age`、`stale-while-revalidate`，默认 `true`）。 */
  readonly respectCacheControl?: boolean;
  /** 当上游响应未设置 `Cache-Control` 时，是否自动补齐 `public, max-age=..., stale-while-revalidate=...`（默认 `true`）。 */
  readonly emitCacheControl?: boolean;
  /** 是否允许缓存携带 `Authorization` 请求头的请求（默认 `false`，防止跨用户隐私泄漏）。 */
  readonly cacheAuthenticated?: boolean;
  /** 是否允许缓存携带 `Set-Cookie` 响应头的响应（默认 `false`，防止会话串号）。 */
  readonly cacheSetCookie?: boolean;
  /** 缓存命中状态响应头名称（默认 `"x-cache"`；设为 `false` 不输出该响应头）。 */
  readonly cacheHeader?: string | false;
  /** 自定义缓存存储实例（与 `sqlite` 互斥；默认使用 `MemoryResponseCacheStore`）。 */
  readonly store?: ResponseCacheStore;
  /** 基于 Bun 原生 `bun:sqlite` 的持久化存储快捷配置（传文件路径字符串或 `SqliteCacheStoreOptions`，与 `store` 互斥）。 */
  readonly sqlite?: string | SqliteCacheStoreOptions;
  /** 按请求跳过缓存的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /** 可选时钟函数（返回毫秒时间戳，默认 `Date.now`，便于确定性测试）。 */
  readonly now?: () => number;
}

export type CacheOptions = HttpCacheOptions;

const ALLOWED_KEYS = [
  "ttlMs",
  "swrMs",
  "maxBytes",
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

const SQLITE_ALLOWED_KEYS = ["path", "tableName", "maxEntries", "wal", "busyTimeoutMs"] as const;

const PRESERVED_304 = new Set([
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "last-modified",
  "vary",
]);

const STRIPPED_STORED_HEADERS = new Set([
  "age",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const TABLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertKeys(obj: unknown, allowed: readonly string[], label: string): void {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new HttpDefinitionError(`${label} options must be an object.`);
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new HttpDefinitionError(`${label}: unknown option "${key}".`);
    }
  }
}

const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

/**
 * 有界 O(1) LRU 内存响应缓存存储。
 * `get` / `set` 均为纯同步操作，使缓存命中与 `304` 协商完整保留零 `Promise` 同步快速路径。
 */
export class MemoryResponseCacheStore implements ResponseCacheStore {
  readonly #entries = new Map<string, ResponseCacheEntry>();
  readonly #maxEntries: number;

  constructor(maxEntries = 1_000) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new HttpDefinitionError(
        "MemoryResponseCacheStore maxEntries must be a positive integer.",
      );
    }
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): ResponseCacheEntry | undefined {
    const found = this.#entries.get(key);
    if (found === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, found);
    return found;
  }

  set(key: string, entry: ResponseCacheEntry): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.#maxEntries) {
      let checked = 0;
      for (const [k, v] of this.#entries) {
        if (v.staleUntil <= entry.storedAt) this.#entries.delete(k);
        if (++checked >= 16 || this.#entries.size < this.#maxEntries) break;
      }
      if (this.#entries.size >= this.#maxEntries) {
        const oldest = this.#entries.keys().next().value;
        if (oldest !== undefined) this.#entries.delete(oldest);
      }
    }
    this.#entries.set(key, entry);
  }

  delete(key: string): boolean {
    return this.#entries.delete(key);
  }

  prune(now = Date.now()): number {
    let removed = 0;
    for (const [k, v] of this.#entries) {
      if (v.staleUntil <= now) {
        this.#entries.delete(k);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.#entries.clear();
  }

  close(): void {
    this.#entries.clear();
  }
}

interface SqliteCacheRow {
  readonly status: number;
  readonly status_text: string;
  readonly headers_json: string;
  readonly body: Uint8Array;
  readonly etag: string;
  readonly stored_at: number;
  readonly fresh_until: number;
  readonly stale_until: number;
}

/**
 * 基于 Bun 原生 `bun:sqlite` 的零依赖持久化 HTTP 响应缓存存储。
 * 采用预编译 `Statement` 与 WAL 模式，`get` / `set` 均为同步调用，进程重启后仍可直接命中缓存与 SWR 窗口。
 */
export class SqliteResponseCacheStore implements ResponseCacheStore {
  readonly db: Database;
  readonly #maxEntries: number;
  readonly #statements: Statement[] = [];
  readonly #stmtGet: Statement<SqliteCacheRow, [string]>;
  readonly #stmtUpsert: Statement<
    unknown,
    [string, number, string, string, Uint8Array, string, number, number, number, number]
  >;
  readonly #stmtDelete: Statement<unknown, [string]>;
  readonly #stmtPrune: Statement<unknown, [number]>;
  readonly #stmtCount: Statement<{ readonly cnt: number }, []>;
  readonly #stmtTrim: Statement<unknown, [number]>;
  readonly #stmtClear: Statement<unknown, []>;
  #closed = false;

  constructor(pathOrOptions: string | SqliteCacheStoreOptions = ":memory:") {
    const opts: SqliteCacheStoreOptions =
      typeof pathOrOptions === "string" ? { path: pathOrOptions } : pathOrOptions;
    assertKeys(opts, SQLITE_ALLOWED_KEYS, "SqliteResponseCacheStore");

    const rawPath = opts.path ?? ":memory:";
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      throw new HttpDefinitionError("SqliteResponseCacheStore path must be a non-empty string.");
    }
    const tableName = opts.tableName ?? "sunx_http_cache";
    if (typeof tableName !== "string" || !TABLE_IDENT_RE.test(tableName)) {
      throw new HttpDefinitionError(
        "SqliteResponseCacheStore tableName must match /^[A-Za-z_][A-Za-z0-9_]*$/.",
      );
    }
    const maxEntries = opts.maxEntries ?? 1_000;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new HttpDefinitionError(
        "SqliteResponseCacheStore maxEntries must be a positive integer.",
      );
    }
    const busyTimeoutMs = opts.busyTimeoutMs ?? 5_000;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new HttpDefinitionError(
        "SqliteResponseCacheStore busyTimeoutMs must be a non-negative integer.",
      );
    }

    const isMemory = rawPath === ":memory:";
    if (!isMemory) {
      mkdirSync(dirname(resolve(rawPath)), { recursive: true });
    }

    this.#maxEntries = maxEntries;
    this.db = isMemory ? new Database(":memory:") : new Database(rawPath, { create: true });
    this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    if (!isMemory && opts.wal !== false) {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }

    this.db.exec(
      `CREATE TABLE IF NOT EXISTS "${tableName}" (
        key TEXT PRIMARY KEY,
        status INTEGER NOT NULL,
        status_text TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        body BLOB NOT NULL,
        etag TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        fresh_until INTEGER NOT NULL,
        stale_until INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS "idx_${tableName}_stale" ON "${tableName}" (stale_until);
      CREATE INDEX IF NOT EXISTS "idx_${tableName}_updated" ON "${tableName}" (updated_at);`,
    );

    this.#stmtGet = this.#prepare<SqliteCacheRow, [string]>(
      `SELECT status, status_text, headers_json, body, etag, stored_at, fresh_until, stale_until FROM "${tableName}" WHERE key = ?1`,
    );
    this.#stmtUpsert = this.#prepare(
      `INSERT OR REPLACE INTO "${tableName}" (key, status, status_text, headers_json, body, etag, stored_at, fresh_until, stale_until, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    );
    this.#stmtDelete = this.#prepare(`DELETE FROM "${tableName}" WHERE key = ?1`);
    this.#stmtPrune = this.#prepare(`DELETE FROM "${tableName}" WHERE stale_until <= ?1`);
    this.#stmtCount = this.#prepare<{ readonly cnt: number }, []>(
      `SELECT COUNT(*) AS cnt FROM "${tableName}"`,
    );
    this.#stmtTrim = this.#prepare(
      `DELETE FROM "${tableName}" WHERE key IN (SELECT key FROM "${tableName}" ORDER BY updated_at ASC, rowid ASC LIMIT ?1)`,
    );
    this.#stmtClear = this.#prepare(`DELETE FROM "${tableName}"`);
  }

  #prepare<RowType, ParamsType extends SQLQueryBindings[]>(
    sql: string,
  ): Statement<RowType, ParamsType> {
    const stmt = this.db.prepare(sql);
    this.#statements.push(stmt);
    return stmt as unknown as Statement<RowType, ParamsType>;
  }

  get size(): number {
    if (this.#closed) return 0;
    return this.#stmtCount.get()?.cnt ?? 0;
  }

  get(key: string): ResponseCacheEntry | undefined {
    if (this.#closed) return undefined;
    const row = this.#stmtGet.get(key);
    if (!row) return undefined;
    const rawBody = row.body;
    const body =
      rawBody instanceof Uint8Array
        ? new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
        : new Uint8Array(rawBody as ArrayBufferLike);
    return {
      status: row.status,
      statusText: row.status_text,
      headers: JSON.parse(row.headers_json) as ReadonlyArray<readonly [string, string]>,
      body,
      etag: row.etag,
      storedAt: row.stored_at,
      freshUntil: row.fresh_until,
      staleUntil: row.stale_until,
    };
  }

  set(key: string, entry: ResponseCacheEntry): void {
    if (this.#closed) return;
    this.#stmtUpsert.run(
      key,
      entry.status,
      entry.statusText,
      JSON.stringify(entry.headers),
      entry.body,
      entry.etag,
      entry.storedAt,
      entry.freshUntil,
      entry.staleUntil,
      entry.storedAt,
    );
    const total = this.#stmtCount.get()?.cnt ?? 0;
    if (total > this.#maxEntries) {
      this.#stmtPrune.run(entry.storedAt);
      const remaining = this.#stmtCount.get()?.cnt ?? 0;
      if (remaining > this.#maxEntries) {
        this.#stmtTrim.run(remaining - this.#maxEntries);
      }
    }
  }

  delete(key: string): boolean {
    if (this.#closed) return false;
    return this.#stmtDelete.run(key).changes > 0;
  }

  prune(now = Date.now()): number {
    if (this.#closed) return 0;
    return this.#stmtPrune.run(now).changes;
  }

  clear(): void {
    if (this.#closed) return;
    this.#stmtClear.run();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    // Finalize all prepared statements before closing Database to avoid EBUSY file locks on Windows
    for (let i = 0; i < this.#statements.length; i++) {
      try {
        this.#statements[i]!.finalize();
      } catch {
        /* already finalized */
      }
    }
    this.#statements.length = 0;
    this.db.close();
  }
}

interface ParsedCacheControl {
  readonly noStore: boolean;
  readonly isPrivate: boolean;
  readonly noCache: boolean;
  readonly maxAgeMs: number | undefined;
  readonly sMaxAgeMs: number | undefined;
  readonly swrMs: number | undefined;
}

function parseCacheControl(header: string | null): ParsedCacheControl {
  if (!header) {
    return {
      noStore: false,
      isPrivate: false,
      noCache: false,
      maxAgeMs: undefined,
      sMaxAgeMs: undefined,
      swrMs: undefined,
    };
  }
  let noStore = false;
  let isPrivate = false;
  let noCache = false;
  let maxAgeMs: number | undefined;
  let sMaxAgeMs: number | undefined;
  let swrMs: number | undefined;

  let start = 0;
  while (start < header.length) {
    let comma = header.indexOf(",", start);
    if (comma === -1) comma = header.length;
    const token = header.slice(start, comma).trim();
    if (token) {
      const eq = token.indexOf("=");
      const dir = (eq === -1 ? token : token.slice(0, eq)).trim().toLowerCase();
      const rawVal =
        eq === -1
          ? ""
          : token
              .slice(eq + 1)
              .trim()
              .replace(/^"|"$/g, "");
      if (dir === "no-store") noStore = true;
      else if (dir === "private") isPrivate = true;
      else if (dir === "no-cache") noCache = true;
      else if (dir === "max-age" && /^\d+$/.test(rawVal)) maxAgeMs = Number(rawVal) * 1_000;
      else if (dir === "s-maxage" && /^\d+$/.test(rawVal)) sMaxAgeMs = Number(rawVal) * 1_000;
      else if (dir === "stale-while-revalidate" && /^\d+$/.test(rawVal)) {
        swrMs = Number(rawVal) * 1_000;
      }
    }
    start = comma + 1;
  }
  return { noStore, isPrivate, noCache, maxAgeMs, sMaxAgeMs, swrMs };
}

function stripWeakPrefix(tag: string): string {
  const s = tag.trim();
  return s.startsWith("W/") || s.startsWith("w/") ? s.slice(2).trim() : s;
}

function matchesIfNoneMatch(inmHeader: string | null, etag: string): boolean {
  if (!inmHeader) return false;
  const trimmed = inmHeader.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const target = stripWeakPrefix(etag);
  let start = 0;
  while (start < trimmed.length) {
    let comma = trimmed.indexOf(",", start);
    if (comma === -1) comma = trimmed.length;
    if (stripWeakPrefix(trimmed.slice(start, comma)) === target) return true;
    start = comma + 1;
  }
  return false;
}

function computeWeakEtag(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  const digest = Buffer.from(hasher.digest()).toString("base64url").slice(0, 27);
  return `W/"${bytes.byteLength.toString(16)}-${digest}"`;
}

function extractUrlPathAndQuery(rawUrl: string): string {
  const scheme = rawUrl.indexOf("://");
  if (scheme === -1) return rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
  const slash = rawUrl.indexOf("/", scheme + 3);
  return slash === -1 ? "/" : rawUrl.slice(slash);
}

function buildDefaultKey(ctx: HttpContext, varyHeaders: readonly string[]): string {
  const base = extractUrlPathAndQuery(ctx.request.url);
  if (varyHeaders.length === 0) return base;
  let key = base;
  for (let i = 0; i < varyHeaders.length; i++) {
    const h = varyHeaders[i]!;
    key += `\0${h}=${ctx.headers.get(h) ?? ""}`;
  }
  return key;
}

function mutateHeader(res: Response, name: string | false, value: CacheHitStatus): Response {
  if (name === false) return res;
  try {
    res.headers.set(name, value);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set(name, value);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function buildCachedResponse(
  entry: ResponseCacheEntry,
  method: string,
  inmHeader: string | null,
  now: number,
  statusLabel: CacheHitStatus,
  cacheHeader: string | false,
): Response {
  const ageSec = String(Math.max(0, Math.floor((now - entry.storedAt) / 1_000)));
  if (matchesIfNoneMatch(inmHeader, entry.etag)) {
    const headers = new Headers();
    for (let i = 0; i < entry.headers.length; i++) {
      const pair = entry.headers[i]!;
      if (PRESERVED_304.has(pair[0])) headers.append(pair[0], pair[1]);
    }
    headers.set("etag", entry.etag);
    headers.set("age", ageSec);
    if (cacheHeader !== false) headers.set(cacheHeader, statusLabel);
    return new Response(null, { status: 304, headers });
  }

  const headers = new Headers();
  for (let i = 0; i < entry.headers.length; i++) {
    const pair = entry.headers[i]!;
    headers.append(pair[0], pair[1]);
  }
  headers.set("etag", entry.etag);
  headers.set("content-length", String(entry.body.byteLength));
  headers.set("age", ageSec);
  if (cacheHeader !== false) headers.set(cacheHeader, statusLabel);

  return new Response(method === "HEAD" ? null : (entry.body as Uint8Array<ArrayBuffer>), {
    status: entry.status,
    statusText: entry.statusText,
    headers,
  });
}

type BoundedReadResult =
  | { readonly overflow: false; readonly bytes: Uint8Array }
  | { readonly overflow: true; readonly stream: ReadableStream<Uint8Array> };

async function readBodyWithinLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<BoundedReadResult> {
  if (body === null) return { overflow: false, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
      if (total > maxBytes) {
        // Overflow: seamlessly pass through buffered prefix chunks + remaining stream without losing bytes
        const passthrough = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < chunks.length; i++) {
              controller.enqueue(chunks[i]!);
            }
            chunks.length = 0;
          },
          async pull(controller) {
            const nextChunk = await reader.read();
            if (nextChunk.done) {
              reader.releaseLock();
              controller.close();
            } else {
              controller.enqueue(nextChunk.value);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              reader.releaseLock();
            }
          },
        });
        return { overflow: true, stream: passthrough };
      }
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }

  reader.releaseLock();
  if (chunks.length === 0) return { overflow: false, bytes: new Uint8Array(0) };
  if (chunks.length === 1) return { overflow: false, bytes: chunks[0]! };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { overflow: false, bytes: merged };
}

type FlightOutcome =
  { readonly kind: "cached"; readonly entry: ResponseCacheEntry } | { readonly kind: "bypass" };

interface DeferrableContext {
  deferDispose?(): void;
  dispose?(): Promise<void> | undefined;
  hasPendingCookies?(): boolean;
}

function serializeCacheHeaders(
  headers: Headers,
  etag: string,
  cacheHeader: string | false,
  synthesizedCacheControl: string | undefined,
): ReadonlyArray<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  let hasCacheControl = false;
  headers.forEach((value, rawKey) => {
    const k = rawKey.toLowerCase();
    if (STRIPPED_STORED_HEADERS.has(k) || k === "content-length" || k === "set-cookie") return;
    if (cacheHeader !== false && k === cacheHeader) return;
    if (k === "etag") return;
    if (k === "cache-control") hasCacheControl = true;
    out.push([k, value]);
  });
  for (const cookie of headers.getSetCookie()) {
    out.push(["set-cookie", cookie]);
  }
  if (!hasCacheControl && synthesizedCacheControl !== undefined) {
    out.push(["cache-control", synthesizedCacheControl]);
  }
  out.push(["etag", etag]);
  return out;
}

/**
 * 采用 `stale-while-revalidate`（过期后秒回 + 后台异步单飞刷新）策略的 HTTP 响应缓存中间件：
 * - 自动为可缓存响应生成 SHA-256 弱 `ETag` 并处理 `If-None-Match` → `304 Not Modified`
 * - 内置 `single-flight` 并发归并（冷启动与缓存击穿时 N 个并发请求仅回源 1 次）
 * - 支持内存 LRU（`MemoryResponseCacheStore`）与基于原生 `bun:sqlite` 的持久化存储（`SqliteResponseCacheStore`）
 * - 标记 `sync: true`：非 `GET`/`HEAD` 请求及同步存储的 `HIT` / `STALE` / `304` 响应全程零 `Promise` 开销
 */
export function cache(options: HttpCacheOptions = {}): HttpMiddleware {
  assertKeys(options, ALLOWED_KEYS, "cache");

  const ttlMs = options.ttlMs ?? 60_000;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new HttpDefinitionError("cache ttlMs must be a non-negative finite number.");
  }
  const swrMs = options.swrMs ?? 60_000;
  if (typeof swrMs !== "number" || !Number.isFinite(swrMs) || swrMs < 0) {
    throw new HttpDefinitionError("cache swrMs must be a non-negative finite number.");
  }
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new HttpDefinitionError("cache maxBytes must be a positive integer.");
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
      : new MemoryResponseCacheStore(maxEntries));

  const inflight = new Map<string, Promise<FlightOutcome>>();

  const buildSynthesizedCacheControl = (effTtlMs: number, effSwrMs: number): string | undefined => {
    if (!emitCacheControl) return undefined;
    const maxAgeSec = Math.max(0, Math.floor(effTtlMs / 1_000));
    const swrSec = Math.max(0, Math.floor(effSwrMs / 1_000));
    return swrSec > 0
      ? `public, max-age=${maxAgeSec}, stale-while-revalidate=${swrSec}`
      : `public, max-age=${maxAgeSec}`;
  };

  const evaluateCacheability = (
    res: Response,
    ctx: HttpContext,
  ):
    | { readonly cacheable: false }
    | { readonly cacheable: true; readonly effTtlMs: number; readonly effSwrMs: number } => {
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
    if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
      return { cacheable: false };
    }

    let effTtlMs = ttlMs;
    let effSwrMs = swrMs;
    if (respectCacheControl) {
      const cc = parseCacheControl(res.headers.get("cache-control"));
      if (cc.noStore || cc.isPrivate) return { cacheable: false };
      if (cc.noCache) {
        effTtlMs = 0;
      } else if (cc.sMaxAgeMs !== undefined) {
        effTtlMs = cc.sMaxAgeMs;
      } else if (cc.maxAgeMs !== undefined) {
        effTtlMs = cc.maxAgeMs;
      }
      if (cc.swrMs !== undefined) effSwrMs = cc.swrMs;
    }

    if (effTtlMs <= 0 && effSwrMs <= 0) {
      return { cacheable: false };
    }
    return { cacheable: true, effTtlMs, effSwrMs };
  };

  const captureAndStore = async (
    key: string,
    res: Response,
    effTtlMs: number,
    effSwrMs: number,
  ): Promise<
    | { readonly stored: true; readonly entry: ResponseCacheEntry }
    | { readonly stored: false; readonly passthroughResponse: Response }
  > => {
    const readResult = await readBodyWithinLimit(res.body, maxBytes);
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
    const synthesizedCc = buildSynthesizedCacheControl(effTtlMs, effSwrMs);
    const entry: ResponseCacheEntry = {
      status: res.status,
      statusText: res.statusText,
      headers: serializeCacheHeaders(res.headers, etag, cacheHeader, synthesizedCc),
      body: readResult.bytes,
      etag,
      storedAt,
      freshUntil: storedAt + effTtlMs,
      staleUntil: storedAt + effTtlMs + effSwrMs,
    };
    await store.set(key, entry);
    return { stored: true, entry };
  };

  const triggerBackgroundRevalidation = (
    key: string,
    staleEntry: ResponseCacheEntry,
    ctx: HttpContext,
    proceed: HttpNext,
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
          const effTtlMs = cc?.sMaxAgeMs ?? cc?.maxAgeMs ?? ttlMs;
          const effSwrMs = cc?.swrMs ?? swrMs;
          const storedAt = nowFn();
          const freshened: ResponseCacheEntry = {
            ...staleEntry,
            storedAt,
            freshUntil: storedAt + effTtlMs,
            staleUntil: storedAt + effTtlMs + effSwrMs,
          };
          await store.set(key, freshened);
          return { kind: "cached", entry: freshened };
        }

        const verdict = evaluateCacheability(res, ctx);
        if (!verdict.cacheable) {
          void res.body?.cancel().catch(() => undefined);
          return { kind: "bypass" };
        }
        const captured = await captureAndStore(key, res, verdict.effTtlMs, verdict.effSwrMs);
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
    proceed: HttpNext,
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

  const runLeaderMiss = (key: string, ctx: HttpContext, proceed: HttpNext): Promise<Response> => {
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
        const captured = await captureAndStore(key, res, verdict.effTtlMs, verdict.effSwrMs);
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
    proceed: HttpNext,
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
      const headOut = (proceed as HttpSyncNext)();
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
        return (next as HttpSyncNext)();
      }
      if (!cacheAuthenticated && ctx.headers.has("authorization")) {
        const out = (next as HttpSyncNext)();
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
