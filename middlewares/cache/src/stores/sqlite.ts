// @sunxjs/transform-ignore
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { HttpDefinitionError } from "@sunxjs/http";
import type {
  ResponseCacheEntry,
  ResponseCacheStore,
  SqliteCacheStoreOptions,
} from "../contracts.ts";
import { assertKeys } from "../options.ts";

const SQLITE_ALLOWED_KEYS = ["path", "tableName", "maxEntries", "wal", "busyTimeoutMs"] as const;

const TABLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
