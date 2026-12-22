import { systemIdempotencyClock, type IdempotencyClock } from "../contracts.ts";
import {
  ACQUIRE_LUA,
  COMPLETE_LUA,
  EXTEND_LUA,
  RELEASE_LUA,
  type RedisIdempotencyClient,
} from "../stores/redis/index.ts";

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
