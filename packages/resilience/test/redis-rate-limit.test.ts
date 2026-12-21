import { describe, expect, test } from "bun:test";
import {
  ResilienceClosedError,
  ResilienceConfigurationError,
  ResilienceStoreError,
} from "../index.ts";
import {
  RedisRateLimitStore,
  SLIDING_WINDOW_LUA,
  TOKEN_BUCKET_LUA,
  type RedisRateLimitClient,
} from "../src/stores/redis-rate-limit.ts";
import { verifyRateLimitStoreContract } from "../src/testing/contracts.ts";

/** 在内存中模拟执行 SLIDING_WINDOW_LUA 与 TOKEN_BUCKET_LUA（含 EVALSHA/NOSCRIPT 与拒绝零写入统计）的假 Redis 客户端。 */
function createFakeRedisClient(mode: "send" | "call" = "send") {
  const hashes = new Map<string, Record<string, string>>();
  const loadedScripts = new Map<string, string>();
  const commands: string[] = [];
  let writeCount = 0;
  let closeCalls = 0;
  const sha1 = (s: string) => new Bun.CryptoHasher("sha1").update(s).digest("hex");

  const exec = async (command: string, args: string[]): Promise<unknown> => {
    const cmd = command.toUpperCase();
    commands.push(cmd);
    if (cmd === "DEL") {
      const existed = hashes.delete(args[0]!);
      if (existed) writeCount += 1;
      return existed ? 1 : 0;
    }
    if (cmd === "SCRIPT" && args[0]?.toUpperCase() === "FLUSH") {
      loadedScripts.clear();
      return "OK";
    }
    if (cmd === "EVAL" || cmd === "EVALSHA") {
      let script: string;
      if (cmd === "EVALSHA") {
        const loaded = loadedScripts.get(args[0]!);
        if (loaded === undefined) {
          throw new Error("NOSCRIPT No matching script. Please use EVAL.");
        }
        script = loaded;
      } else {
        script = args[0]!;
        loadedScripts.set(sha1(script), script);
      }
      const key = args[2]!;
      const argv = args.slice(3);

      if (script === SLIDING_WINDOW_LUA) {
        const now = Number(argv[0]);
        const windowMs = Number(argv[1]);
        const limit = Number(argv[2]);
        const cost = Number(argv[3]);
        const windowStart = Math.floor(now / windowMs) * windowMs;
        const elapsed = now - windowStart;
        const data = hashes.get(key);
        const storedStart = data?.windowStart !== undefined ? Number(data.windowStart) : undefined;
        let prev = data?.prev !== undefined ? Number(data.prev) : 0;
        let curr = data?.curr !== undefined ? Number(data.curr) : 0;
        if (storedStart === undefined) {
          prev = 0;
          curr = 0;
        } else if (storedStart !== windowStart) {
          if (windowStart - storedStart === windowMs) {
            prev = curr;
            curr = 0;
          } else {
            prev = 0;
            curr = 0;
          }
        }
        const weight = Math.max(0, (windowMs - elapsed) / windowMs);
        const estimated = prev * weight + curr;
        const resetAt = windowStart + windowMs;
        if (estimated + cost <= limit) {
          curr += cost;
          hashes.set(key, {
            windowStart: String(windowStart),
            prev: String(prev),
            curr: String(curr),
          });
          writeCount += 1;
          return [1, Math.max(0, Math.floor(limit - (estimated + cost))), resetAt, 0];
        }
        const deficit = estimated + cost - limit;
        let retryAfterMs = Math.ceil(windowMs - elapsed);
        if (prev > 0 && curr + cost <= limit) {
          retryAfterMs = Math.ceil((deficit / prev) * windowMs);
        }
        retryAfterMs = Math.max(1, Math.min(Math.ceil(windowMs), retryAfterMs));
        return [0, 0, resetAt, retryAfterMs];
      }

      if (script === TOKEN_BUCKET_LUA) {
        const now = Number(argv[0]);
        const capacity = Number(argv[1]);
        const tokensPerMs = Number(argv[2]);
        const cost = Number(argv[3]);
        const data = hashes.get(key);
        let tokens = data?.tokens !== undefined ? Number(data.tokens) : capacity;
        let lastRefillAt = data?.lastRefillAt !== undefined ? Number(data.lastRefillAt) : now;
        const elapsed = Math.max(0, now - lastRefillAt);
        if (elapsed > 0) {
          tokens = Math.min(capacity, tokens + elapsed * tokensPerMs);
          lastRefillAt = now;
        }
        if (tokens >= cost) {
          tokens -= cost;
          hashes.set(key, { tokens: String(tokens), lastRefillAt: String(lastRefillAt) });
          writeCount += 1;
          const resetAt = now + Math.ceil((capacity - tokens) / tokensPerMs);
          return [1, Math.max(0, Math.floor(tokens)), resetAt, 0];
        }
        const retryAfterMs = Math.max(1, Math.ceil((cost - tokens) / tokensPerMs));
        const resetAt = now + Math.ceil((capacity - tokens) / tokensPerMs);
        return [0, Math.max(0, Math.floor(tokens)), resetAt, retryAfterMs];
      }
    }
    throw new Error(`Unsupported command: ${command}`);
  };

  const client: RedisRateLimitClient =
    mode === "send"
      ? {
          send: exec,
          close: () => {
            closeCalls += 1;
          },
        }
      : {
          call: (command: string, ...args: string[]) => exec(command, args),
          quit: () => {
            closeCalls += 1;
          },
        };

  return {
    client,
    commands,
    getWriteCount: () => writeCount,
    getCloseCalls: () => closeCalls,
  };
}

verifyRateLimitStoreContract("RedisRateLimitStore (send)", (clock) => {
  const fake = createFakeRedisClient("send");
  return {
    store: new RedisRateLimitStore({ client: fake.client, clock }),
    advance: () => undefined,
  };
});

describe("RedisRateLimitStore specifics", () => {
  test("supports ioredis-style call(), ownership boundary, keyPrefix, and error wrapping", async () => {
    const fakeCall = createFakeRedisClient("call");
    const borrowed = new RedisRateLimitStore({
      client: fakeCall.client,
      keyPrefix: "app:rl",
    });

    expect(borrowed.ownsClient).toBe(false);
    expect(borrowed.keyPrefix).toBe("app:rl");
    expect(borrowed.formatKey("u1")).toBe("app:rl:u1");

    const decision = await borrowed.consume({
      key: "u1",
      algorithm: "sliding-window",
      limit: 5,
      windowMs: 1000,
      cost: 1,
    });
    expect(decision.allowed).toBe(true);
    await borrowed.reset("u1");
    await borrowed.close();
    expect(fakeCall.getCloseCalls()).toBe(0);

    // ownsClient: true 时关闭底层 quit()
    const owned = new RedisRateLimitStore({
      client: fakeCall.client,
      ownsClient: true,
    });
    expect(owned.ownsClient).toBe(true);
    await owned.close();
    await owned.close();
    expect(fakeCall.getCloseCalls()).toBe(1);
    await expect(owned.reset("u1")).rejects.toBeInstanceOf(ResilienceClosedError);

    // 底层故障包装为 ResilienceStoreError
    const failing = new RedisRateLimitStore({
      client: {
        send: async () => {
          throw new Error("connection lost");
        },
      },
    });
    await expect(
      failing.consume({ key: "k", algorithm: "sliding-window", limit: 1, windowMs: 1000, cost: 1 }),
    ).rejects.toBeInstanceOf(ResilienceStoreError);
    await expect(failing.reset("k")).rejects.toBeInstanceOf(ResilienceStoreError);

    // 非法返回结构也包装为 ResilienceStoreError
    const badReply = new RedisRateLimitStore({
      client: { send: async () => ["not-enough"] },
    });
    await expect(
      badReply.consume({
        key: "k",
        algorithm: "sliding-window",
        limit: 1,
        windowMs: 1000,
        cost: 1,
      }),
    ).rejects.toBeInstanceOf(ResilienceStoreError);

    // 配置校验
    expect(() => new RedisRateLimitStore(null as never)).toThrow(ResilienceConfigurationError);
    expect(() => new RedisRateLimitStore({ keyPrefix: "bad prefix" })).toThrow(
      ResilienceConfigurationError,
    );
    expect(() => new RedisRateLimitStore({ client: {} as never })).toThrow(
      ResilienceConfigurationError,
    );
  });

  test("skips Redis writes when rejected and uses EVALSHA with NOSCRIPT fallback", async () => {
    expect(SLIDING_WINDOW_LUA.split("HSET").length - 1).toBe(1);
    expect(SLIDING_WINDOW_LUA.split("PEXPIRE").length - 1).toBe(1);
    expect(TOKEN_BUCKET_LUA.split("HSET").length - 1).toBe(1);
    expect(TOKEN_BUCKET_LUA.split("PEXPIRE").length - 1).toBe(1);

    const fake = createFakeRedisClient("send");
    const store = new RedisRateLimitStore({ client: fake.client, clock: { now: () => 10_000 } });

    const first = await store.consume({
      key: "flood",
      algorithm: "sliding-window",
      limit: 1,
      windowMs: 1000,
      cost: 1,
    });
    expect(first.allowed).toBe(true);
    expect(fake.commands.at(-1)).toBe("EVAL");
    expect(fake.getWriteCount()).toBe(1);

    const denied = await store.consume({
      key: "flood",
      algorithm: "sliding-window",
      limit: 1,
      windowMs: 1000,
      cost: 1,
    });
    expect(denied.allowed).toBe(false);
    expect(fake.commands.at(-1)).toBe("EVALSHA");
    expect(fake.getWriteCount()).toBe(1); // 拒绝路径零写入

    await fake.client.send!("SCRIPT", ["FLUSH"]);
    const deniedAgain = await store.consume({
      key: "flood",
      algorithm: "sliding-window",
      limit: 1,
      windowMs: 1000,
      cost: 1,
    });
    expect(deniedAgain.allowed).toBe(false);
    expect(fake.commands.at(-2)).toBe("EVALSHA");
    expect(fake.commands.at(-1)).toBe("EVAL");
    expect(fake.getWriteCount()).toBe(1);

    const tbFirst = await store.consume({
      key: "tb",
      algorithm: "token-bucket",
      limit: 1,
      windowMs: 1000,
      cost: 1,
    });
    expect(tbFirst.allowed).toBe(true);
    expect(fake.getWriteCount()).toBe(2);
    const tbDenied = await store.consume({
      key: "tb",
      algorithm: "token-bucket",
      limit: 1,
      windowMs: 1000,
      cost: 1,
    });
    expect(tbDenied.allowed).toBe(false);
    expect(fake.getWriteCount()).toBe(2);

    await store.close();
  });
});
