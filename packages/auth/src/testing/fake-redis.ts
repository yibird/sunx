import { systemAuthClock, type AuthClock } from "../contracts.ts";
import { DELETE_SESSION_LUA, SET_SESSION_LUA } from "../stores/redis/index.ts";
import { isNonEmptyString, isNumber, isString } from "@sunxjs/core/internal";

export interface FakeRedisAuthClient {
  send(command: string, args: string[]): Promise<unknown>;
  close(): Promise<void>;
  readonly closed: boolean;
  readonly commands: readonly string[];
}

interface FakeStringEntry {
  readonly value: string;
  readonly expiresAt?: number;
}

interface FakeSetEntry {
  readonly members: Set<string>;
  expiresAt?: number;
}

/**
 * 确定性内存 Fake Redis 客户端（完整模拟 `GET`/`SET PX`/`DEL`/`MGET`/`SADD`/`SREM`/`SMEMBERS`/`PTTL`/`PEXPIRE`
 * 以及 `RedisAuthStore` 的两个原子 Lua 脚本），无需外部 Redis 即可完成全量契约与并发测试。
 */
export function createFakeRedisAuthClient(clock: AuthClock = systemAuthClock): FakeRedisAuthClient {
  const strings = new Map<string, FakeStringEntry>();
  const sets = new Map<string, FakeSetEntry>();
  const loadedScripts = new Map<string, string>();
  const commands: string[] = [];
  let closed = false;

  const execScript = (script: string, keys: readonly string[], argv: readonly string[]) => {
    if (script === SET_SESSION_LUA) {
      const ttl = Number(argv[1]);
      setString(keys[0]!, argv[0]!, ttl);
      if (argv[3] === "1") {
        sadd(keys[1]!, [argv[2]!]);
        const cur = pttl(keys[1]!);
        if (cur < ttl) {
          pexpire(keys[1]!, ttl);
        }
      } else {
        srem(keys[1]!, [argv[2]!]);
      }
      return 1;
    }

    if (script === DELETE_SESSION_LUA) {
      const existing = getString(keys[0]!);
      let subjectId = argv[2] ?? "";
      if (existing && subjectId.length === 0) {
        try {
          const decoded = JSON.parse(existing) as { subjectId?: unknown };
          if (isString(decoded.subjectId)) {
            subjectId = decoded.subjectId;
          }
        } catch {
          // ignore malformed
        }
      }
      const deleted = delKey(keys[0]!);
      if (subjectId.length > 0) {
        srem(`${argv[0]!}${subjectId}`, [argv[1]!]);
      }
      return deleted;
    }

    if (script.includes("rec.lastActiveAt = tonumber(ARGV[2])")) {
      const raw = getString(keys[0]!);
      if (!raw) return 0;
      const rec = JSON.parse(raw) as Record<string, unknown>;
      if (rec.status !== "active") return 0;
      const now = Number(argv[0]);
      if (isNumber(rec.expiresAt) && now >= rec.expiresAt) return 0;
      if (isNumber(rec.activeExpiresAt) && now >= rec.activeExpiresAt) return 0;
      rec.lastActiveAt = Number(argv[1]);
      rec.expiresAt = Number(argv[2]);
      if (argv[3] !== "") rec.activeExpiresAt = Number(argv[3]);
      const ttl = Number(argv[4]);
      setString(keys[0]!, JSON.stringify(rec), ttl);
      if (isNonEmptyString(rec.subjectId)) {
        const subjKey = `${argv[5]!}${rec.subjectId}`;
        if (pttl(subjKey) < ttl) pexpire(subjKey, ttl);
      }
      return 1;
    }

    throw new Error(`Unsupported EVAL script in FakeRedisAuthClient.`);
  };

  const isExpired = (expiresAt: number | undefined): boolean =>
    expiresAt !== undefined && clock.now() >= expiresAt;

  const getString = (key: string): string | null => {
    const entry = strings.get(key);
    if (!entry) return null;
    if (isExpired(entry.expiresAt)) {
      strings.delete(key);
      return null;
    }
    return entry.value;
  };

  const getSet = (key: string): FakeSetEntry | undefined => {
    const entry = sets.get(key);
    if (!entry) return undefined;
    if (isExpired(entry.expiresAt)) {
      sets.delete(key);
      return undefined;
    }
    return entry;
  };

  const setString = (key: string, value: string, px?: number): void => {
    strings.set(key, {
      value,
      ...(px === undefined ? {} : { expiresAt: clock.now() + px }),
    });
  };

  const delKey = (key: string): number => {
    let count = 0;
    const s = strings.get(key);
    if (s) {
      strings.delete(key);
      if (!isExpired(s.expiresAt)) count++;
    }
    const set = sets.get(key);
    if (set) {
      sets.delete(key);
      if (!isExpired(set.expiresAt)) count++;
    }
    return count;
  };

  const sadd = (key: string, members: readonly string[]): number => {
    let entry = getSet(key);
    if (!entry) {
      entry = { members: new Set<string>() };
      sets.set(key, entry);
    }
    let added = 0;
    for (const m of members) {
      if (!entry.members.has(m)) {
        entry.members.add(m);
        added++;
      }
    }
    return added;
  };

  const srem = (key: string, members: readonly string[]): number => {
    const entry = getSet(key);
    if (!entry) return 0;
    let removed = 0;
    for (const m of members) {
      if (entry.members.delete(m)) removed++;
    }
    if (entry.members.size === 0) sets.delete(key);
    return removed;
  };

  const pttl = (key: string): number => {
    const str = strings.get(key);
    if (str) {
      if (isExpired(str.expiresAt)) {
        strings.delete(key);
        return -2;
      }
      return str.expiresAt === undefined ? -1 : Math.max(0, str.expiresAt - clock.now());
    }
    const set = getSet(key);
    if (!set) return -2;
    return set.expiresAt === undefined ? -1 : Math.max(0, set.expiresAt - clock.now());
  };

  const pexpire = (key: string, ms: number): number => {
    const str = strings.get(key);
    if (str && !isExpired(str.expiresAt)) {
      strings.set(key, { value: str.value, expiresAt: clock.now() + ms });
      return 1;
    }
    const set = getSet(key);
    if (set) {
      set.expiresAt = clock.now() + ms;
      return 1;
    }
    return 0;
  };

  return {
    get closed() {
      return closed;
    },
    get commands() {
      return commands;
    },
    async close() {
      closed = true;
    },
    async send(command: string, args: string[]): Promise<unknown> {
      if (closed) throw new Error("FakeRedisAuthClient is closed.");
      const cmd = command.toUpperCase();
      commands.push(cmd);

      switch (cmd) {
        case "GET":
          return getString(args[0]!);
        case "MGET":
          return args.map((key) => getString(key));
        case "SET": {
          const key = args[0]!;
          const value = args[1]!;
          let px: number | undefined;
          for (let i = 2; i < args.length; i++) {
            if (args[i]?.toUpperCase() === "PX" && args[i + 1] !== undefined) {
              px = Number(args[i + 1]);
              i++;
            }
          }
          setString(key, value, px);
          return "OK";
        }
        case "DEL": {
          let total = 0;
          for (const key of args) total += delKey(key);
          return total;
        }
        case "SADD":
          return sadd(args[0]!, args.slice(1));
        case "SREM":
          return srem(args[0]!, args.slice(1));
        case "SMEMBERS": {
          const set = getSet(args[0]!);
          return set ? [...set.members] : [];
        }
        case "PTTL":
          return pttl(args[0]!);
        case "PEXPIRE":
          return pexpire(args[0]!, Number(args[1]));
        case "EVALSHA": {
          const sha = args[0]!;
          const script = loadedScripts.get(sha);
          if (!script) {
            throw new Error(`NOSCRIPT No matching script. Please use EVAL.`);
          }
          const numKeys = Number(args[1]);
          const keys = args.slice(2, 2 + numKeys);
          const argv = args.slice(2 + numKeys);
          return execScript(script, keys, argv);
        }
        case "EVAL": {
          const script = args[0]!;
          const sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
          loadedScripts.set(sha, script);
          const numKeys = Number(args[1]);
          const keys = args.slice(2, 2 + numKeys);
          const argv = args.slice(2 + numKeys);
          return execScript(script, keys, argv);
        }
        default:
          throw new Error(`Unsupported Redis command "${cmd}" in FakeRedisAuthClient.`);
      }
    },
  };
}
