// @sunxjs/transform-ignore
import type { HttpContext } from "@sunxjs/http";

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

export interface MemoryResponseCacheStoreOptions {
  /** 最大缓存条目数（默认 `1_000`）。 */
  readonly maxEntries?: number;
  /** 可选总字节预算（按 `entry.body.byteLength` 计；超出时优先清理过期条目再按 LRU 淘汰）。 */
  readonly maxTotalBytes?: number;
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
  readonly busyTimeout?: number;
}

export interface HttpCacheOptions {
  /** 默认新鲜期毫秒数（默认 `60_000`，即 60 秒；当上游响应含 `s-maxage`/`max-age` 且开启 `respectCacheControl` 时以上游为准）。 */
  readonly ttl?: number;
  /** 默认 `stale-while-revalidate` 宽限窗口毫秒数（默认 `60_000`；设为 `0` 禁用过期秒回）。 */
  readonly swr?: number;
  /** 允许缓存的最大响应体字节数（默认 `5 MiB`，超出则零截断流式透传并标记 `BYPASS`）。 */
  readonly maxBytes?: number;
  /** 默认内存存储的可选总字节预算（按 `entry.body.byteLength` 计，超出时优先清理过期条目再按 LRU 淘汰）。 */
  readonly maxTotalBytes?: number;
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
