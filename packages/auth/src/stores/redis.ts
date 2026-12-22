import type { Disposable } from "@sunxjs/core";
import { errorMessage } from "@sunxjs/core/internal";
import {
  systemAuthClock,
  type AuthClock,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { AuthClosedError, AuthConfigurationError, AuthStoreError } from "../errors.ts";

/**
 * 最小 Redis 命令客户端接口：
 * - 与 Bun 1.4+ 原生 `Bun.RedisClient` (`send(command, args)`) 100% 兼容；
 * - 同时兼容 `ioredis` 风格的 `call(command, ...args)` 客户端，可直接复用应用已有 Redis 连接。
 */
export type RedisAuthClient =
  | {
      send(command: string, args: string[]): Promise<unknown>;
      call?(command: string, ...args: string[]): Promise<unknown>;
      connect?(): Promise<void>;
      close?(): void | Promise<void>;
      quit?(): void | Promise<unknown>;
      readonly connected?: boolean;
    }
  | {
      send?(command: string, args: string[]): Promise<unknown>;
      call(command: string, ...args: string[]): Promise<unknown>;
      connect?(): Promise<void>;
      close?(): void | Promise<void>;
      quit?(): void | Promise<unknown>;
      readonly connected?: boolean;
    };

export interface RedisAuthStoreOptions {
  /** 外部复用客户端；默认 `ownsClient = false`，`store.close()` 不会关闭外部连接。 */
  readonly client?: RedisAuthClient;
  readonly ownsClient?: boolean;
  /** 未传 `client` 时用于内部创建 `new Bun.RedisClient(url, redisOptions)`。 */
  readonly url?: string;
  readonly redisOptions?: Bun.RedisOptions;
  /** Redis Key 命名空间前缀，默认 `"sunx:auth"`。 */
  readonly keyPrefix?: string;
  readonly clock?: AuthClock;
}

/**
 * 原子写入会话并维护主体活跃会话集合（SET）与过期时间：
 * - KEYS[1] = session key
 * - KEYS[2] = subject active-session SET key
 * - ARGV[1] = JSON serialized AuthSessionRecord
 * - ARGV[2] = ttlMs (PX)
 * - ARGV[3] = sessionId
 * - ARGV[4] = "1" (active) | "0" (tombstone)
 */
export const SET_SESSION_LUA = [
  "local ttl = tonumber(ARGV[2])",
  "redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)",
  "if ARGV[4] == '1' then",
  "  redis.call('SADD', KEYS[2], ARGV[3])",
  "  local cur = redis.call('PTTL', KEYS[2])",
  "  if cur < ttl then",
  "    redis.call('PEXPIRE', KEYS[2], ttl)",
  "  end",
  "else",
  "  redis.call('SREM', KEYS[2], ARGV[3])",
  "end",
  "return 1",
].join("\n");

/**
 * 原子删除会话并同步从主体活跃会话集合移除：
 * - KEYS[1] = session key
 * - ARGV[1] = subject key prefix (`${prefix}:${realm}:subj:`)
 * - ARGV[2] = sessionId
 * - ARGV[3] = optional known subjectId (empty string if unknown)
 */
export const DELETE_SESSION_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "local subjectId = ARGV[3]",
  "if existing and (not subjectId or subjectId == '') then",
  "  local ok, decoded = pcall(cjson.decode, existing)",
  "  if ok and type(decoded) == 'table' and type(decoded.subjectId) == 'string' then",
  "    subjectId = decoded.subjectId",
  "  end",
  "end",
  "local deleted = redis.call('DEL', KEYS[1])",
  "if subjectId and subjectId ~= '' then",
  "  redis.call('SREM', ARGV[1] .. subjectId, ARGV[2])",
  "end",
  "return deleted",
].join("\n");

/**
 * 原子续期会话：仅当记录仍处于 `"active"` 且未过期时更新活跃时间与过期时间并同步延长主体索引 TTL。
 * - KEYS[1] = session key
 * - ARGV[1] = now (ms)
 * - ARGV[2] = lastActiveAt (ms)
 * - ARGV[3] = expiresAt (ms)
 * - ARGV[4] = activeExpiresAt (ms or empty string)
 * - ARGV[5] = ttlMs (PX)
 * - ARGV[6] = subject key prefix (`${prefix}:${realm}:subj:`)
 */
const TOUCH_SESSION_LUA = [
  "local raw = redis.call('GET', KEYS[1])",
  "if not raw then return 0 end",
  "local ok, rec = pcall(cjson.decode, raw)",
  "if not ok or type(rec) ~= 'table' then return 0 end",
  "if rec.status ~= 'active' then return 0 end",
  "local now = tonumber(ARGV[1])",
  "if type(rec.expiresAt) == 'number' and now >= rec.expiresAt then return 0 end",
  "if type(rec.activeExpiresAt) == 'number' and now >= rec.activeExpiresAt then return 0 end",
  "rec.lastActiveAt = tonumber(ARGV[2])",
  "rec.expiresAt = tonumber(ARGV[3])",
  "if ARGV[4] ~= '' then rec.activeExpiresAt = tonumber(ARGV[4]) end",
  "local ttl = tonumber(ARGV[5])",
  "redis.call('SET', KEYS[1], cjson.encode(rec), 'PX', ttl)",
  "if type(rec.subjectId) == 'string' and rec.subjectId ~= '' then",
  "  local subjKey = ARGV[6] .. rec.subjectId",
  "  local cur = redis.call('PTTL', subjKey)",
  "  if cur < ttl then redis.call('PEXPIRE', subjKey, ttl) end",
  "end",
  "return 1",
].join("\n");

const SCRIPT_SHA_CACHE = new Map<string, string>();
function getScriptSha(script: string): string {
  let sha = SCRIPT_SHA_CACHE.get(script);
  if (!sha) {
    sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
    SCRIPT_SHA_CACHE.set(script, sha);
  }
  return sha;
}

function assertPrefix(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new AuthConfigurationError(
      "RedisAuthStore keyPrefix must be a non-empty string without whitespace.",
    );
  }
  return value;
}

function toNumberFlag(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "bigint") return Number(raw);
  if (typeof raw === "string") return Number(raw);
  return 0;
}

function parseSessionRecord(raw: unknown): AuthSessionRecord {
  if (typeof raw !== "string") {
    throw new Error("Redis auth session payload is not a JSON string.");
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Redis auth session payload is not a JSON object.");
  }
  if (
    typeof parsed.sessionId !== "string" ||
    typeof parsed.realm !== "string" ||
    typeof parsed.subjectId !== "string" ||
    typeof parsed.tokenHash !== "string"
  ) {
    throw new Error("Redis auth session payload is missing required fields.");
  }
  const status = parsed.status;
  if (status !== "active" && status !== "kicked" && status !== "replaced") {
    throw new Error("Redis auth session payload has invalid status.");
  }
  const data =
    typeof parsed.data === "object" && parsed.data !== null && !Array.isArray(parsed.data)
      ? Object.freeze({ ...(parsed.data as Record<string, unknown>) })
      : Object.freeze({});
  return Object.freeze({
    sessionId: parsed.sessionId,
    realm: parsed.realm,
    subjectId: parsed.subjectId,
    tokenHash: parsed.tokenHash,
    ...(typeof parsed.device === "string" ? { device: parsed.device } : {}),
    data,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    lastActiveAt: typeof parsed.lastActiveAt === "number" ? parsed.lastActiveAt : 0,
    expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
    ...(typeof parsed.activeExpiresAt === "number"
      ? { activeExpiresAt: parsed.activeExpiresAt }
      : {}),
    status,
    ...(typeof parsed.revokedAt === "number" ? { revokedAt: parsed.revokedAt } : {}),
    ...(parsed.revokeReason === "kicked" || parsed.revokeReason === "replaced"
      ? { revokeReason: parsed.revokeReason }
      : {}),
  });
}

/**
 * 基于 Redis 的分布式会话存储（零第三方依赖，默认支持 Bun 原生 `Bun.RedisClient` 与 `ioredis`）：
 * - 会话写入与主体索引更新全部走原子 Lua 脚本，不使用 `KEYS` 命令；
 * - 严格遵守连接所有权边界（默认不关闭外部传入的共享客户端）。
 */
export class RedisAuthStore implements AuthStore, Disposable, AsyncDisposable {
  readonly name = "redis";

  readonly #client: RedisAuthClient;
  readonly #ownsClient: boolean;
  readonly #keyPrefix: string;
  readonly #clock: AuthClock;
  #closed = false;

  constructor(options: RedisAuthStoreOptions = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new AuthConfigurationError("RedisAuthStore options must be an object.");
    }

    this.#keyPrefix =
      options.keyPrefix === undefined ? "sunx:auth" : assertPrefix(options.keyPrefix);
    this.#clock = options.clock ?? systemAuthClock;

    if (options.client !== undefined) {
      const client = options.client;
      if (
        client === null ||
        typeof client !== "object" ||
        Array.isArray(client) ||
        (typeof client.send !== "function" && typeof client.call !== "function")
      ) {
        throw new AuthConfigurationError(
          "RedisAuthStore client must implement send(command, args) or call(command, ...args).",
        );
      }
      this.#client = client;
      this.#ownsClient = options.ownsClient ?? false;
    } else {
      if (typeof Bun === "undefined" || typeof Bun.RedisClient !== "function") {
        throw new AuthConfigurationError(
          "Bun.RedisClient is unavailable in this runtime; pass a custom RedisAuthClient via options.client.",
        );
      }
      this.#client = new Bun.RedisClient(
        options.url,
        options.redisOptions,
      ) as unknown as RedisAuthClient;
      this.#ownsClient = true;
    }
  }

  get ownsClient(): boolean {
    return this.#ownsClient;
  }

  get keyPrefix(): string {
    return this.#keyPrefix;
  }

  get closed(): boolean {
    return this.#closed;
  }

  formatSessionKey(realm: string, sessionId: string): string {
    return `${this.#keyPrefix}:${realm}:sess:${sessionId}`;
  }

  formatSubjectKey(realm: string, subjectId: string): string {
    return `${this.#keyPrefix}:${realm}:subj:${subjectId}`;
  }

  async getSession(realm: string, sessionId: string): Promise<AuthSessionRecord | undefined> {
    this.#assertOpen();
    const key = this.formatSessionKey(realm, sessionId);
    try {
      const raw = await this.#command("GET", [key]);
      if (raw === null || raw === undefined) return undefined;
      return parseSessionRecord(raw);
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "getSession",
        `Redis auth store getSession failed for "${realm}:${sessionId}".`,
        { cause },
      );
    }
  }

  async setSession(record: AuthSessionRecord, ttlMs: number): Promise<void> {
    this.#assertOpen();
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      await this.deleteSession(record.realm, record.sessionId, record.subjectId);
      return;
    }

    const sessionKey = this.formatSessionKey(record.realm, record.sessionId);
    const subjectKey = this.formatSubjectKey(record.realm, record.subjectId);
    const serialized = JSON.stringify(record);
    const activeFlag = record.status === "active" ? "1" : "0";
    try {
      await this.#eval(
        SET_SESSION_LUA,
        [sessionKey, subjectKey],
        [serialized, String(Math.ceil(ttlMs)), record.sessionId, activeFlag],
      );
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "setSession",
        `Redis auth store setSession failed for "${record.realm}:${record.sessionId}".`,
        { cause },
      );
    }
  }

  async touchSession(
    realm: string,
    sessionId: string,
    update: {
      readonly lastActiveAt: number;
      readonly expiresAt: number;
      readonly activeExpiresAt?: number;
    },
    ttlMs: number,
  ): Promise<boolean> {
    this.#assertOpen();
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
    const sessionKey = this.formatSessionKey(realm, sessionId);
    const subjectPrefix = `${this.#keyPrefix}:${realm}:subj:`;
    try {
      const reply = await this.#eval(
        TOUCH_SESSION_LUA,
        [sessionKey],
        [
          String(this.#clock.now()),
          String(update.lastActiveAt),
          String(update.expiresAt),
          update.activeExpiresAt === undefined ? "" : String(update.activeExpiresAt),
          String(Math.ceil(ttlMs)),
          subjectPrefix,
        ],
      );
      return toNumberFlag(reply) > 0;
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "touchSession",
        `Redis auth store touchSession failed for "${realm}:${sessionId}".`,
        { cause },
      );
    }
  }

  async deleteSession(realm: string, sessionId: string, subjectId?: string): Promise<boolean> {
    this.#assertOpen();
    const sessionKey = this.formatSessionKey(realm, sessionId);
    const subjectPrefix = `${this.#keyPrefix}:${realm}:subj:`;
    try {
      const reply = await this.#eval(
        DELETE_SESSION_LUA,
        [sessionKey],
        [subjectPrefix, sessionId, subjectId ?? ""],
      );
      return toNumberFlag(reply) > 0;
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "deleteSession",
        `Redis auth store deleteSession failed for "${realm}:${sessionId}".`,
        { cause },
      );
    }
  }

  async listSubjectSessions(
    realm: string,
    subjectId: string,
  ): Promise<readonly AuthSessionRecord[]> {
    this.#assertOpen();
    const subjectKey = this.formatSubjectKey(realm, subjectId);
    try {
      const membersRaw = await this.#command("SMEMBERS", [subjectKey]);
      if (!Array.isArray(membersRaw) || membersRaw.length === 0) {
        return Object.freeze([]);
      }
      const sessionIds = membersRaw.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      if (sessionIds.length === 0) return Object.freeze([]);

      const keys = sessionIds.map((id) => this.formatSessionKey(realm, id));
      const valuesRaw = await this.#command("MGET", keys);
      const values = Array.isArray(valuesRaw) ? valuesRaw : [];

      const now = this.#clock.now();
      const active: AuthSessionRecord[] = [];
      const staleIds: string[] = [];

      for (let i = 0; i < sessionIds.length; i++) {
        const sessionId = sessionIds[i]!;
        const raw = values[i];
        if (raw === null || raw === undefined) {
          staleIds.push(sessionId);
          continue;
        }
        try {
          const rec = parseSessionRecord(raw);
          if (
            rec.status !== "active" ||
            now >= rec.expiresAt ||
            (rec.activeExpiresAt !== undefined && now >= rec.activeExpiresAt)
          ) {
            staleIds.push(sessionId);
            continue;
          }
          active.push(rec);
        } catch {
          staleIds.push(sessionId);
        }
      }

      if (staleIds.length > 0) {
        try {
          await this.#command("SREM", [subjectKey, ...staleIds]);
        } catch {
          // 惰性索引清理失败不影响读结果
        }
      }

      active.sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId));
      return Object.freeze(active);
    } catch (cause) {
      throw new AuthStoreError(
        this.name,
        "listSubjectSessions",
        `Redis auth store listSubjectSessions failed for "${realm}:${subjectId}".`,
        { cause },
      );
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#ownsClient) return;
    if (typeof this.#client.close === "function") {
      await this.#client.close();
    } else if (typeof this.#client.quit === "function") {
      await this.#client.quit();
    }
  }

  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new AuthClosedError("RedisAuthStore is closed.");
    }
  }

  async #eval(script: string, keys: readonly string[], args: readonly string[]): Promise<unknown> {
    const sha = getScriptSha(script);
    try {
      return await this.#command("EVALSHA", [sha, String(keys.length), ...keys, ...args]);
    } catch (error) {
      const msg = errorMessage(error);
      if (msg.includes("NOSCRIPT")) {
        return this.#command("EVAL", [script, String(keys.length), ...keys, ...args]);
      }
      throw error;
    }
  }

  async #command(command: string, args: string[]): Promise<unknown> {
    if (typeof this.#client.send === "function") {
      return this.#client.send(command, args);
    }
    return this.#client.call!(command, ...args);
  }
}
