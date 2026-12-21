import {
  systemIdempotencyClock,
  type AcquireInput,
  type AcquireResult,
  type CompleteInput,
  type IdempotencyClock,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "../contracts.ts";
import {
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyStoreError,
} from "../errors.ts";

/**
 * 最小 Redis 命令客户端接口：
 * - Bun 1.4+ 原生 `Bun.RedisClient` 结构上 100% 满足 `send(command, args)`；
 * - 同时兼容 `ioredis` 风格的 `call(command, ...args)` 客户端，便于直接复用应用已有 Redis 连接。
 */
export type RedisIdempotencyClient =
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

/** `RedisIdempotencyStore` 配置选项。 */
export interface RedisIdempotencyStoreOptions {
  /**
   * 外部传入的 `Bun.RedisClient`、`ioredis` 或兼容客户端。
   * 遵循严格所有权边界：默认 `ownsClient = false`，`store.close()` 不会关闭外部复用的共享连接。
   */
  readonly client?: RedisIdempotencyClient;
  /**
   * 是否由当前 store 负责关闭 `client`。
   * 外部传入 `client` 时默认 `false`；内部通过 `url` 创建 `Bun.RedisClient` 时恒为 `true`。
   */
  readonly ownsClient?: boolean;
  /** 连接 URL（仅在未传 `client` 时用于内部创建 `new Bun.RedisClient(url, redisOptions)`）。 */
  readonly url?: string;
  /** 传给内部 `Bun.RedisClient` 构造函数的附加选项。 */
  readonly redisOptions?: Bun.RedisOptions;
  /** Redis Key 命名空间前缀，默认 `"sunx:idempotency"`。 */
  readonly keyPrefix?: string;
  /** 可注入时钟（用于记录 `createdAt` / `updatedAt` / `expiresAt` 元数据）。 */
  readonly clock?: IdempotencyClock;
}

/**
 * 原子获取锁 Lua 脚本：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = JSON serialized processing record
 * - ARGV[2] = lockTtlMs (PX)
 * 返回：`[1, payload]` 表示成功获取锁；`[0, existing]` 表示已存在未过期记录。
 */
export const ACQUIRE_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if existing then",
  "  return {0, existing}",
  "end",
  "redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])",
  "return {1, ARGV[1]}",
].join("\n");

/**
 * 原子提交完成态 Lua 脚本（带栅栏令牌校验）：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = expected lockToken
 * - ARGV[2] = JSON serialized completed record
 * - ARGV[3] = ttlMs (PX)
 * 返回：`1` 表示提交成功；`0` 表示键不存在、状态非 processing 或 lockToken 不匹配。
 */
export const COMPLETE_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if not existing then",
  "  return 0",
  "end",
  "local ok, decoded = pcall(cjson.decode, existing)",
  "if not ok or type(decoded) ~= 'table' then",
  "  return 0",
  "end",
  "if decoded.state ~= 'processing' or decoded.lockToken ~= ARGV[1] then",
  "  return 0",
  "end",
  "redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])",
  "return 1",
].join("\n");

/**
 * 原子释放锁 Lua 脚本（带栅栏令牌校验）：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = expected lockToken
 * 返回：`1` 表示已释放；`0` 表示键不存在或非当前锁持有者。
 */
export const RELEASE_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if not existing then",
  "  return 0",
  "end",
  "local ok, decoded = pcall(cjson.decode, existing)",
  "if not ok or type(decoded) ~= 'table' then",
  "  return 0",
  "end",
  "if decoded.state ~= 'processing' or decoded.lockToken ~= ARGV[1] then",
  "  return 0",
  "end",
  "return redis.call('DEL', KEYS[1])",
].join("\n");

/**
 * 原子续租 Lua 脚本（带栅栏令牌校验）：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = expected lockToken
 * - ARGV[2] = updatedAt (ms)
 * - ARGV[3] = expiresAt (ms)
 * - ARGV[4] = lockTtlMs (PX)
 * 返回：`1` 表示续租成功；`0` 表示锁已过期或被其他工作线程接管。
 */
export const EXTEND_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if not existing then",
  "  return 0",
  "end",
  "local ok, decoded = pcall(cjson.decode, existing)",
  "if not ok or type(decoded) ~= 'table' then",
  "  return 0",
  "end",
  "if decoded.state ~= 'processing' or decoded.lockToken ~= ARGV[1] then",
  "  return 0",
  "end",
  "decoded.updatedAt = tonumber(ARGV[2])",
  "decoded.expiresAt = tonumber(ARGV[3])",
  "redis.call('SET', KEYS[1], cjson.encode(decoded), 'PX', ARGV[4])",
  "return 1",
].join("\n");

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPrefix(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new IdempotencyConfigurationError(
      `${label} must be a non-empty string without whitespace.`,
    );
  }
  return value;
}

function parseStoredRecord<T>(raw: unknown, fallbackKey: string): IdempotencyRecord<T> {
  if (typeof raw !== "string") {
    throw new Error("Redis idempotency record payload is not a JSON string.");
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!isObjectLike(parsed)) {
    throw new Error("Redis idempotency record payload is not a JSON object.");
  }
  const state = parsed.state;
  const lockToken = parsed.lockToken;
  if ((state !== "processing" && state !== "completed") || typeof lockToken !== "string") {
    throw new Error("Redis idempotency record is missing required state or lockToken fields.");
  }
  return Object.freeze({
    key: typeof parsed.key === "string" ? parsed.key : fallbackKey,
    state,
    lockToken,
    ...(typeof parsed.fingerprint === "string" ? { fingerprint: parsed.fingerprint } : {}),
    ...("value" in parsed && parsed.value !== undefined ? { value: parsed.value as T } : {}),
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
  });
}

const SCRIPT_SHAS = new Map<string, string>();

function scriptSha(script: string): string {
  const hit = SCRIPT_SHAS.get(script);
  if (hit !== undefined) return hit;
  const sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
  SCRIPT_SHAS.set(script, sha);
  return sha;
}

function isNoScriptError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.includes("NOSCRIPT");
}

function toNumberFlag(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "bigint") return Number(raw);
  if (typeof raw === "string") return Number(raw);
  return 0;
}

/**
 * 基于 Redis 的分布式幂等存储（零第三方依赖，默认复用或使用 Bun 原生 `Bun.RedisClient`）：
 * - 支持直接注入共享的 `Bun.RedisClient` 或 `ioredis` 客户端，遵循连接所有权边界（不关闭外部共享连接）；
 * - `acquire` / `complete` / `release` / `extend` 均采用原子 Lua 脚本 + `lockToken` 栅栏校验，
 *   消除跨节点竞态条件与锁超时后的误覆盖风险。
 */
export class RedisIdempotencyStore implements IdempotencyStore {
  readonly name = "redis";

  readonly #client: RedisIdempotencyClient;
  readonly #ownsClient: boolean;
  readonly #keyPrefix: string;
  readonly #clock: IdempotencyClock;
  readonly #loadedScripts = new Set<string>();
  #closed = false;

  constructor(options: RedisIdempotencyStoreOptions = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new IdempotencyConfigurationError("RedisIdempotencyStore options must be an object.");
    }

    this.#keyPrefix =
      options.keyPrefix === undefined
        ? "sunx:idempotency"
        : assertPrefix(options.keyPrefix, "keyPrefix");
    this.#clock = options.clock ?? systemIdempotencyClock;

    if (options.client !== undefined) {
      const client = options.client;
      if (
        client === null ||
        typeof client !== "object" ||
        Array.isArray(client) ||
        (typeof client.send !== "function" && typeof client.call !== "function")
      ) {
        throw new IdempotencyConfigurationError(
          "RedisIdempotencyStore client must implement send(command, args) or call(command, ...args).",
        );
      }
      this.#client = client;
      this.#ownsClient = options.ownsClient ?? false;
    } else {
      if (typeof Bun === "undefined" || typeof Bun.RedisClient !== "function") {
        throw new IdempotencyConfigurationError(
          "Bun.RedisClient is unavailable in this runtime; pass a custom RedisIdempotencyClient via options.client.",
        );
      }
      this.#client = new Bun.RedisClient(
        options.url,
        options.redisOptions,
      ) as unknown as RedisIdempotencyClient;
      this.#ownsClient = true;
    }
  }

  /** 返回当前存储是否拥有并负责在 `close()` 时关闭底层 Redis 客户端。 */
  get ownsClient(): boolean {
    return this.#ownsClient;
  }

  /** 返回当前使用的 Redis Key 命名空间前缀。 */
  get keyPrefix(): string {
    return this.#keyPrefix;
  }

  /** 计算底层完整 Redis Key（便于诊断与测试）。 */
  formatKey(key: string): string {
    return `${this.#keyPrefix}:${key}`;
  }

  async acquire<T = unknown>(input: AcquireInput): Promise<AcquireResult<T>> {
    this.#assertOpen();
    const now = this.#clock.now();
    const record: IdempotencyRecord<T> = {
      key: input.key,
      state: "processing",
      lockToken: input.lockToken,
      ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
      createdAt: now,
      updatedAt: now,
      expiresAt: now + input.lockTtlMs,
    };
    const serialized = JSON.stringify(record);
    const redisKey = this.formatKey(input.key);

    try {
      const reply = await this.#eval(
        ACQUIRE_LUA,
        [redisKey],
        [serialized, String(input.lockTtlMs)],
      );
      if (!Array.isArray(reply) || reply.length < 2) {
        throw new Error("Unexpected Redis EVAL reply for acquire.");
      }
      const acquired = toNumberFlag(reply[0]) === 1;
      if (acquired) {
        return { acquired: true, record: Object.freeze(record) };
      }
      return {
        acquired: false,
        record: parseStoredRecord<T>(reply[1], input.key),
      };
    } catch (cause) {
      throw new IdempotencyStoreError(
        this.name,
        "acquire",
        `Redis idempotency acquire failed for key "${input.key}".`,
        { cause },
      );
    }
  }

  async complete<T = unknown>(input: CompleteInput<T>): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const redisKey = this.formatKey(input.key);

    let createdAt = input.createdAt ?? now;
    let existingFingerprint = input.fingerprint;
    try {
      if (input.createdAt === undefined) {
        const currentRaw = await this.#command("GET", [redisKey]);
        if (typeof currentRaw !== "string") {
          return false;
        }
        const current = parseStoredRecord(currentRaw, input.key);
        if (current.state !== "processing" || current.lockToken !== input.lockToken) {
          return false;
        }
        createdAt = current.createdAt;
        existingFingerprint ??= current.fingerprint;
      }

      const completed: IdempotencyRecord<T> = {
        key: input.key,
        state: "completed",
        lockToken: input.lockToken,
        ...(existingFingerprint === undefined ? {} : { fingerprint: existingFingerprint }),
        ...(input.value === undefined ? {} : { value: input.value }),
        createdAt,
        updatedAt: now,
        expiresAt: now + input.ttlMs,
      };
      const reply = await this.#eval(
        COMPLETE_LUA,
        [redisKey],
        [input.lockToken, JSON.stringify(completed), String(input.ttlMs)],
      );
      return toNumberFlag(reply) === 1;
    } catch (cause) {
      throw new IdempotencyStoreError(
        this.name,
        "complete",
        `Redis idempotency complete failed for key "${input.key}".`,
        { cause },
      );
    }
  }

  async release(key: string, lockToken: string): Promise<boolean> {
    this.#assertOpen();
    const redisKey = this.formatKey(key);
    try {
      const reply = await this.#eval(RELEASE_LUA, [redisKey], [lockToken]);
      return toNumberFlag(reply) === 1;
    } catch (cause) {
      throw new IdempotencyStoreError(
        this.name,
        "release",
        `Redis idempotency release failed for key "${key}".`,
        { cause },
      );
    }
  }

  async extend(key: string, lockToken: string, lockTtlMs: number): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const redisKey = this.formatKey(key);
    try {
      const reply = await this.#eval(
        EXTEND_LUA,
        [redisKey],
        [lockToken, String(now), String(now + lockTtlMs), String(lockTtlMs)],
      );
      return toNumberFlag(reply) === 1;
    } catch (cause) {
      throw new IdempotencyStoreError(
        this.name,
        "extend",
        `Redis idempotency extend failed for key "${key}".`,
        { cause },
      );
    }
  }

  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined> {
    this.#assertOpen();
    const redisKey = this.formatKey(key);
    try {
      const raw = await this.#command("GET", [redisKey]);
      if (raw === null || raw === undefined) return undefined;
      return parseStoredRecord<T>(raw, key);
    } catch (cause) {
      throw new IdempotencyStoreError(
        this.name,
        "get",
        `Redis idempotency get failed for key "${key}".`,
        { cause },
      );
    }
  }

  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const redisKey = this.formatKey(key);
    try {
      const reply = await this.#command("DEL", [redisKey]);
      return toNumberFlag(reply) > 0;
    } catch (cause) {
      throw new IdempotencyStoreError(
        this.name,
        "delete",
        `Redis idempotency delete failed for key "${key}".`,
        { cause },
      );
    }
  }

  /** 幂等关闭存储；仅当 `ownsClient === true` 时关闭底层 Redis 客户端。 */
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

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("RedisIdempotencyStore is closed.");
    }
  }

  async #eval(script: string, keys: readonly string[], args: readonly string[]): Promise<unknown> {
    const sha = scriptSha(script);
    if (this.#loadedScripts.has(sha)) {
      try {
        return await this.#command("EVALSHA", [sha, String(keys.length), ...keys, ...args]);
      } catch (error) {
        if (!isNoScriptError(error)) throw error;
        this.#loadedScripts.delete(sha);
      }
    }
    const result = await this.#command("EVAL", [script, String(keys.length), ...keys, ...args]);
    this.#loadedScripts.add(sha);
    return result;
  }

  async #command(command: string, args: string[]): Promise<unknown> {
    if (typeof this.#client.send === "function") {
      return this.#client.send(command, args);
    }
    return this.#client.call!(command, ...args);
  }
}
