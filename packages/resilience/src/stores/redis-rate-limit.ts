import {
  systemResilienceClock,
  type RateLimitConsumeInput,
  type RateLimitDecision,
  type RateLimitStore,
  type ResilienceClock,
} from "../contracts.ts";
import {
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceStoreError,
} from "../errors.ts";
import { assertObject, assertPositiveFinite } from "../internal/utils.ts";

/**
 * 最小 Redis 客户端协议：
 * - Bun 1.4+ 原生 `Bun.RedisClient` 结构上 100% 满足 `send(command, args)`；
 * - 同时兼容 `ioredis` 风格的 `call(command, ...args)`，可直接复用应用已有 Redis 连接。
 */
export type RedisRateLimitClient =
  | {
      send(command: string, args: string[]): Promise<unknown>;
      call?(command: string, ...args: string[]): Promise<unknown>;
      close?(): void | Promise<void>;
      quit?(): void | Promise<unknown>;
    }
  | {
      send?(command: string, args: string[]): Promise<unknown>;
      call(command: string, ...args: string[]): Promise<unknown>;
      close?(): void | Promise<void>;
      quit?(): void | Promise<unknown>;
    };

/** `RedisRateLimitStore` 配置选项。 */
export interface RedisRateLimitStoreOptions {
  /**
   * 外部传入的 `Bun.RedisClient`、`ioredis` 或兼容客户端。
   * 遵循严格所有权边界：外部传入默认 `ownsClient = false`，`close()` 不会误关共享连接。
   */
  readonly client?: RedisRateLimitClient;
  /** 是否由当前 store 负责关闭 `client`；内部通过 `url` 创建时恒为 `true`。 */
  readonly ownsClient?: boolean;
  /** 未传 `client` 时用于创建内部 `new Bun.RedisClient(url, redisOptions)` 的连接 URL。 */
  readonly url?: string;
  /** 传给内部 `Bun.RedisClient` 构造函数的附加选项。 */
  readonly redisOptions?: Bun.RedisOptions;
  /** Redis Key 命名空间前缀，默认 `"sunx:resilience:ratelimit"`。 */
  readonly keyPrefix?: string;
  /** 可注入时钟，便于确定性单测。 */
  readonly clock?: ResilienceClock;
}

/**
 * 原子平滑滑动窗口计数 Lua 脚本：
 * - KEYS[1] = Redis Hash Key
 * - ARGV[1] = now (ms)
 * - ARGV[2] = windowMs
 * - ARGV[3] = limit
 * - ARGV[4] = cost
 * 返回：`{ allowed (1|0), remaining, resetAt, retryAfterMs }`
 */
export const SLIDING_WINDOW_LUA = [
  "local now = tonumber(ARGV[1])",
  "local windowMs = tonumber(ARGV[2])",
  "local limit = tonumber(ARGV[3])",
  "local cost = tonumber(ARGV[4])",
  "local windowStart = math.floor(now / windowMs) * windowMs",
  "local elapsed = now - windowStart",
  "local data = redis.call('HMGET', KEYS[1], 'windowStart', 'prev', 'curr')",
  "local storedStart = tonumber(data[1])",
  "local prev = tonumber(data[2]) or 0",
  "local curr = tonumber(data[3]) or 0",
  "if storedStart == nil then",
  "  prev = 0",
  "  curr = 0",
  "elseif storedStart ~= windowStart then",
  "  if (windowStart - storedStart) == windowMs then",
  "    prev = curr",
  "    curr = 0",
  "  else",
  "    prev = 0",
  "    curr = 0",
  "  end",
  "end",
  "local weight = math.max(0, (windowMs - elapsed) / windowMs)",
  "local estimated = prev * weight + curr",
  "local resetAt = windowStart + windowMs",
  "local ttlMs = math.max(1, math.ceil(windowMs * 2))",
  "if estimated + cost <= limit then",
  "  curr = curr + cost",
  "  redis.call('HSET', KEYS[1], 'windowStart', tostring(windowStart), 'prev', tostring(prev), 'curr', tostring(curr))",
  "  redis.call('PEXPIRE', KEYS[1], ttlMs)",
  "  local remaining = math.max(0, math.floor(limit - (estimated + cost)))",
  "  return {1, remaining, resetAt, 0}",
  "end",
  "local deficit = estimated + cost - limit",
  "local retryAfterMs = math.ceil(windowMs - elapsed)",
  "if prev > 0 and (curr + cost) <= limit then",
  "  retryAfterMs = math.ceil((deficit / prev) * windowMs)",
  "end",
  "if retryAfterMs < 1 then retryAfterMs = 1 end",
  "if retryAfterMs > math.ceil(windowMs) then retryAfterMs = math.ceil(windowMs) end",
  "return {0, 0, resetAt, retryAfterMs}",
].join("\n");

/**
 * 原子令牌桶 Lua 脚本：
 * - KEYS[1] = Redis Hash Key
 * - ARGV[1] = now (ms)
 * - ARGV[2] = capacity
 * - ARGV[3] = tokensPerMs
 * - ARGV[4] = cost
 * - ARGV[5] = ttlMs
 * 返回：`{ allowed (1|0), remaining, resetAt, retryAfterMs }`
 */
export const TOKEN_BUCKET_LUA = [
  "local now = tonumber(ARGV[1])",
  "local capacity = tonumber(ARGV[2])",
  "local tokensPerMs = tonumber(ARGV[3])",
  "local cost = tonumber(ARGV[4])",
  "local ttlMs = math.max(1, math.ceil(tonumber(ARGV[5])))",
  "local data = redis.call('HMGET', KEYS[1], 'tokens', 'lastRefillAt')",
  "local tokens = tonumber(data[1])",
  "local lastRefillAt = tonumber(data[2])",
  "if tokens == nil or lastRefillAt == nil then",
  "  tokens = capacity",
  "  lastRefillAt = now",
  "else",
  "  local elapsed = math.max(0, now - lastRefillAt)",
  "  if elapsed > 0 then",
  "    tokens = math.min(capacity, tokens + elapsed * tokensPerMs)",
  "    lastRefillAt = now",
  "  end",
  "end",
  "if tokens >= cost then",
  "  tokens = tokens - cost",
  "  redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'lastRefillAt', tostring(lastRefillAt))",
  "  redis.call('PEXPIRE', KEYS[1], ttlMs)",
  "  local remaining = math.max(0, math.floor(tokens))",
  "  local resetAt = now + math.ceil((capacity - tokens) / tokensPerMs)",
  "  return {1, remaining, resetAt, 0}",
  "end",
  "local retryAfterMs = math.max(1, math.ceil((cost - tokens) / tokensPerMs))",
  "local resetAt = now + math.ceil((capacity - tokens) / tokensPerMs)",
  "return {0, math.max(0, math.floor(tokens)), resetAt, retryAfterMs}",
].join("\n");

function assertPrefix(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new ResilienceConfigurationError(
      `${label} must be a non-empty string without whitespace.`,
    );
  }
  return value;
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

function toNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "bigint") return Number(raw);
  if (typeof raw === "string") return Number(raw);
  return Number.NaN;
}

/**
 * 基于 Redis 的分布式限流存储（零第三方依赖，原生支持 `Bun.RedisClient`）：
 * - 滑动窗口与令牌桶均通过单次原子 Lua 脚本执行，消除跨节点竞态；
 * - 严格遵守连接所有权边界，复用外部客户端时关闭 store 不会误关共享连接。
 */
export class RedisRateLimitStore implements RateLimitStore {
  readonly name = "redis";

  readonly #client: RedisRateLimitClient;
  readonly #ownsClient: boolean;
  readonly #keyPrefix: string;
  readonly #clock: ResilienceClock;
  readonly #loadedScripts = new Set<string>();
  #closed = false;

  constructor(options: RedisRateLimitStoreOptions = {}) {
    assertObject(options, "RedisRateLimitStore options must be an object.");
    this.#keyPrefix =
      options.keyPrefix === undefined
        ? "sunx:resilience:ratelimit"
        : assertPrefix(options.keyPrefix, "keyPrefix");
    this.#clock = options.clock ?? systemResilienceClock;

    if (options.client !== undefined) {
      if (
        typeof options.client !== "object" ||
        options.client === null ||
        Array.isArray(options.client) ||
        (typeof options.client.send !== "function" && typeof options.client.call !== "function")
      ) {
        throw new ResilienceConfigurationError(
          "RedisRateLimitStore client must implement send(command, args) or call(command, ...args).",
        );
      }
      this.#client = options.client;
      this.#ownsClient = options.ownsClient ?? false;
    } else {
      if (typeof Bun === "undefined" || typeof Bun.RedisClient !== "function") {
        throw new ResilienceConfigurationError(
          "Bun.RedisClient is unavailable; pass a custom RedisRateLimitClient via options.client.",
        );
      }
      this.#client = new Bun.RedisClient(
        options.url,
        options.redisOptions,
      ) as unknown as RedisRateLimitClient;
      this.#ownsClient = true;
    }
  }

  get ownsClient(): boolean {
    return this.#ownsClient;
  }

  get keyPrefix(): string {
    return this.#keyPrefix;
  }

  formatKey(key: string): string {
    return `${this.#keyPrefix}:${key}`;
  }

  async consume(input: RateLimitConsumeInput): Promise<RateLimitDecision> {
    this.#assertOpen();
    const limit = assertPositiveFinite(input.limit, "limit");
    const windowMs = assertPositiveFinite(input.windowMs, "windowMs");
    const cost = assertPositiveFinite(input.cost, "cost");
    const now = this.#clock.now();
    const redisKey = this.formatKey(input.key);

    try {
      let reply: unknown;
      if (input.algorithm === "token-bucket") {
        const ratePerSecond =
          input.refillPerSecond === undefined
            ? limit / (windowMs / 1000)
            : assertPositiveFinite(input.refillPerSecond, "refillPerSecond");
        const tokensPerMs = ratePerSecond / 1000;
        const ttlMs = Math.ceil(limit / tokensPerMs) + windowMs;
        reply = await this.#eval(
          TOKEN_BUCKET_LUA,
          [redisKey],
          [String(now), String(limit), String(tokensPerMs), String(cost), String(ttlMs)],
        );
      } else {
        reply = await this.#eval(
          SLIDING_WINDOW_LUA,
          [redisKey],
          [String(now), String(windowMs), String(limit), String(cost)],
        );
      }

      if (!Array.isArray(reply) || reply.length < 4) {
        throw new Error("Unexpected Redis EVAL reply for rate limit consume.");
      }

      const allowed = toNumber(reply[0]) === 1;
      const remaining = Math.max(0, toNumber(reply[1]));
      const resetAt = toNumber(reply[2]);
      const retryAfterMs = Math.max(0, toNumber(reply[3]));
      if (
        !Number.isFinite(remaining) ||
        !Number.isFinite(resetAt) ||
        !Number.isFinite(retryAfterMs)
      ) {
        throw new Error("Redis EVAL returned non-finite rate limit values.");
      }

      return Object.freeze({
        allowed,
        limit,
        remaining,
        resetAt,
        retryAfterMs,
      });
    } catch (cause) {
      throw new ResilienceStoreError(
        this.name,
        "consume",
        `Redis rate limit consume failed for key "${input.key}".`,
        { cause },
      );
    }
  }

  async reset(key: string): Promise<void> {
    this.#assertOpen();
    const redisKey = this.formatKey(key);
    try {
      await this.#command("DEL", [redisKey]);
    } catch (cause) {
      throw new ResilienceStoreError(
        this.name,
        "reset",
        `Redis rate limit reset failed for key "${key}".`,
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

  #assertOpen(): void {
    if (this.#closed) {
      throw new ResilienceClosedError("RedisRateLimitStore is closed.");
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
