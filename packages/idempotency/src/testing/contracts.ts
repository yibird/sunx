import { describe, expect, it } from "bun:test";
import {
  systemIdempotencyClock,
  type IdempotencyClock,
  type IdempotencyStore,
} from "../contracts.ts";
import { IdempotencyClosedError } from "../errors.ts";
import {
  ACQUIRE_LUA,
  COMPLETE_LUA,
  EXTEND_LUA,
  RELEASE_LUA,
  type RedisIdempotencyClient,
} from "../stores/redis.ts";

/** 内存模拟 Redis 客户端（支持 `send` 与 `call`、PX 过期以及全部 4 个幂等 Lua 脚本），便于无真实 Redis 时测试。 */
export type FakeRedisClient = RedisIdempotencyClient & {
  readonly commands: ReadonlyArray<{ readonly command: string; readonly args: readonly string[] }>;
  readonly keys: () => string[];
  readonly closed: () => boolean;
  /** 注入下一次命令抛出的故障（用于测试容错降级与错误包装）。 */
  failNext(error: Error): void;
  clear(): void;
};

/** 创建支持 `@sunxjs/idempotency` Lua 脚本与 PX TTL 的内存仿真 Redis 客户端。 */
export function createFakeRedisClient(
  options: {
    readonly clock?: IdempotencyClock;
    readonly mode?: "bun" | "ioredis";
  } = {},
): FakeRedisClient {
  const clock = options.clock ?? systemIdempotencyClock;
  const mode = options.mode ?? "bun";
  const data = new Map<string, { value: string; expiresAt: number | undefined }>();
  const loadedScripts = new Map<string, string>();
  const commands: Array<{ readonly command: string; readonly args: readonly string[] }> = [];
  let isClosed = false;
  let nextError: Error | undefined;

  const sha1 = (script: string): string =>
    new Bun.CryptoHasher("sha1").update(script).digest("hex");

  const readKey = (key: string): string | null => {
    const entry = data.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= clock.now()) {
      data.delete(key);
      return null;
    }
    return entry.value;
  };

  const setKey = (key: string, value: string, pxMs?: number): void => {
    data.set(key, {
      value,
      expiresAt: pxMs === undefined ? undefined : clock.now() + pxMs,
    });
  };

  const execute = async (command: string, args: string[]): Promise<unknown> => {
    commands.push({ command: command.toUpperCase(), args: [...args] });
    if (nextError !== undefined) {
      const err = nextError;
      nextError = undefined;
      throw err;
    }
    if (isClosed) {
      throw new Error("FakeRedisClient is closed.");
    }

    const cmd = command.toUpperCase();
    if (cmd === "GET") {
      return readKey(args[0]!);
    }
    if (cmd === "DEL") {
      let deleted = 0;
      for (const k of args) {
        if (readKey(k) !== null && data.delete(k)) deleted += 1;
      }
      return deleted;
    }
    if (cmd === "SET") {
      const key = args[0]!;
      const value = args[1]!;
      let px: number | undefined;
      for (let i = 2; i < args.length; i += 1) {
        if (args[i]?.toUpperCase() === "PX" && args[i + 1] !== undefined) {
          px = Number(args[i + 1]);
        }
      }
      setKey(key, value, px);
      return "OK";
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
      const numKeys = Number(args[1]!);
      const keys = args.slice(2, 2 + numKeys);
      const argv = args.slice(2 + numKeys);
      const key = keys[0]!;

      if (script === ACQUIRE_LUA) {
        const existing = readKey(key);
        if (existing !== null) {
          return [0, existing];
        }
        setKey(key, argv[0]!, Number(argv[1]!));
        return [1, argv[0]!];
      }

      if (script === COMPLETE_LUA) {
        const existing = readKey(key);
        if (existing === null) return 0;
        let decoded: Record<string, unknown>;
        try {
          decoded = JSON.parse(existing) as Record<string, unknown>;
        } catch {
          return 0;
        }
        if (decoded.state !== "processing" || decoded.lockToken !== argv[0]) {
          return 0;
        }
        setKey(key, argv[1]!, Number(argv[2]!));
        return 1;
      }

      if (script === RELEASE_LUA) {
        const existing = readKey(key);
        if (existing === null) return 0;
        let decoded: Record<string, unknown>;
        try {
          decoded = JSON.parse(existing) as Record<string, unknown>;
        } catch {
          return 0;
        }
        if (decoded.state !== "processing" || decoded.lockToken !== argv[0]) {
          return 0;
        }
        return data.delete(key) ? 1 : 0;
      }

      if (script === EXTEND_LUA) {
        const existing = readKey(key);
        if (existing === null) return 0;
        let decoded: Record<string, unknown>;
        try {
          decoded = JSON.parse(existing) as Record<string, unknown>;
        } catch {
          return 0;
        }
        if (decoded.state !== "processing" || decoded.lockToken !== argv[0]) {
          return 0;
        }
        decoded.updatedAt = Number(argv[1]!);
        decoded.expiresAt = Number(argv[2]!);
        setKey(key, JSON.stringify(decoded), Number(argv[3]!));
        return 1;
      }

      throw new Error(`Unsupported Lua script in FakeRedisClient: ${script}`);
    }

    throw new Error(`Unsupported Redis command in FakeRedisClient: ${cmd}`);
  };

  const base = {
    get connected() {
      return !isClosed;
    },
    commands,
    keys: () => [...data.keys()].filter((k) => readKey(k) !== null),
    closed: () => isClosed,
    failNext(error: Error) {
      nextError = error;
    },
    clear() {
      data.clear();
    },
  };
  if (mode === "bun") {
    return {
      ...base,
      send: (command: string, args: string[]) => execute(command, args),
      close: () => {
        isClosed = true;
      },
    };
  }
  return {
    ...base,
    call: (command: string, ...args: string[]) => execute(command, args),
    quit: async () => {
      isClosed = true;
      return "OK";
    },
  };
}

/** 契约测试套件配置。 */
export interface IdempotencyStoreContractOptions {
  readonly name: string;
  readonly createStore: (clock: {
    now(): number;
    advance(ms: number): void;
  }) => Promise<IdempotencyStore> | IdempotencyStore;
  readonly verifyClose?: boolean;
}

/**
 * 幂等存储通用契约测试套件：
 * 用于验证 `MemoryIdempotencyStore`、`RedisIdempotencyStore` 及任意自定义存储实现完全遵循语义契约。
 */
export function verifyIdempotencyStoreContract(options: IdempotencyStoreContractOptions): void {
  describe(`${options.name} IdempotencyStore contract`, () => {
    const createClock = () => {
      let current = 1_700_000_000_000;
      return {
        now: () => current,
        advance(ms: number) {
          current += ms;
        },
      };
    };

    it("acquires a new key once and returns existing processing record on duplicate acquire", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        const first = await store.acquire({
          key: "order:1",
          lockToken: "tok-1",
          lockTtlMs: 5_000,
          fingerprint: "fp-a",
        });
        expect(first.acquired).toBe(true);
        expect(first.record.state).toBe("processing");
        expect(first.record.lockToken).toBe("tok-1");
        expect(first.record.fingerprint).toBe("fp-a");

        const second = await store.acquire({
          key: "order:1",
          lockToken: "tok-2",
          lockTtlMs: 5_000,
          fingerprint: "fp-b",
        });
        expect(second.acquired).toBe(false);
        expect(second.record.state).toBe("processing");
        expect(second.record.lockToken).toBe("tok-1");
        expect(second.record.fingerprint).toBe("fp-a");
      } finally {
        await store.close?.();
      }
    });

    it("enforces fencing lockToken on complete, release, and extend", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        await store.acquire({
          key: "pay:1",
          lockToken: "tok-a",
          lockTtlMs: 5_000,
          fingerprint: "fp-1",
        });

        // 错误的 lockToken 不能续租、释放或提交
        expect(await store.extend("pay:1", "tok-wrong", 10_000)).toBe(false);
        expect(await store.release("pay:1", "tok-wrong")).toBe(false);
        expect(
          await store.complete({
            key: "pay:1",
            lockToken: "tok-wrong",
            ttlMs: 60_000,
            value: { hacked: true },
          }),
        ).toBe(false);

        // 正确的 lockToken 可续租并提交完成态
        clock.advance(2_000);
        expect(await store.extend("pay:1", "tok-a", 10_000)).toBe(true);
        const extended = await store.get("pay:1");
        expect(extended?.expiresAt).toBe(clock.now() + 10_000);

        expect(
          await store.complete({
            key: "pay:1",
            lockToken: "tok-a",
            ttlMs: 60_000,
            value: { id: "pay_123", amount: 99 },
          }),
        ).toBe(true);

        const completed = await store.get<{ id: string; amount: number }>("pay:1");
        expect(completed?.state).toBe("completed");
        expect(completed?.value).toEqual({ id: "pay_123", amount: 99 });
        expect(completed?.fingerprint).toBe("fp-1");

        // 完成后即使携带原 token 也不能再次 complete / release / extend
        expect(await store.extend("pay:1", "tok-a", 10_000)).toBe(false);
        expect(await store.release("pay:1", "tok-a")).toBe(false);
        expect(
          await store.complete({
            key: "pay:1",
            lockToken: "tok-a",
            ttlMs: 60_000,
            value: { id: "new" },
          }),
        ).toBe(false);
      } finally {
        await store.close?.();
      }
    });

    it("releases processing lock and allows subsequent re-acquire", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        await store.acquire({ key: "retry:1", lockToken: "tok-1", lockTtlMs: 5_000 });
        expect(await store.release("retry:1", "tok-1")).toBe(true);
        expect(await store.get("retry:1")).toBeUndefined();

        const next = await store.acquire({ key: "retry:1", lockToken: "tok-2", lockTtlMs: 5_000 });
        expect(next.acquired).toBe(true);
        expect(next.record.lockToken).toBe("tok-2");
      } finally {
        await store.close?.();
      }
    });

    it("expires processing locks and completed records according to TTL", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        await store.acquire({ key: "exp:lock", lockToken: "tok-1", lockTtlMs: 1_000 });
        clock.advance(1_001);
        expect(await store.get("exp:lock")).toBeUndefined();

        const reacquired = await store.acquire({
          key: "exp:lock",
          lockToken: "tok-2",
          lockTtlMs: 1_000,
        });
        expect(reacquired.acquired).toBe(true);
        expect(reacquired.record.lockToken).toBe("tok-2");

        await store.complete({ key: "exp:lock", lockToken: "tok-2", ttlMs: 5_000, value: "ok" });
        expect((await store.get("exp:lock"))?.state).toBe("completed");

        clock.advance(5_001);
        expect(await store.get("exp:lock")).toBeUndefined();
      } finally {
        await store.close?.();
      }
    });

    it("supports explicit delete() of any active record", async () => {
      const clock = createClock();
      const store = await options.createStore(clock);
      try {
        expect(await store.delete("missing")).toBe(false);
        await store.acquire({ key: "del:1", lockToken: "tok-1", lockTtlMs: 5_000 });
        await store.complete({ key: "del:1", lockToken: "tok-1", ttlMs: 60_000, value: "v" });
        expect(await store.delete("del:1")).toBe(true);
        expect(await store.delete("del:1")).toBe(false);
        expect(await store.get("del:1")).toBeUndefined();
      } finally {
        await store.close?.();
      }
    });

    if (options.verifyClose !== false) {
      it("supports idempotent close() and rejects post-close operations", async () => {
        const clock = createClock();
        const store = await options.createStore(clock);
        await store.close?.();
        await store.close?.();
        await expect(store.get("any")).rejects.toBeInstanceOf(IdempotencyClosedError);
      });
    }
  });
}
