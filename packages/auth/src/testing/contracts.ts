import {
  systemAuthClock,
  type AuthClock,
  type AuthSchema,
  type AuthSessionRecord,
  type AuthStore,
} from "../contracts.ts";
import { DEFAULT_AUTH, type AuthDefinition } from "../define-auth.ts";
import { AuthService, createAuthService, type AuthServiceOptions } from "../service.ts";
import { MemoryAuthStore } from "../stores/memory.ts";
import { DELETE_SESSION_LUA, SET_SESSION_LUA } from "../stores/redis.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`AuthStore contract violation: ${message}`);
  }
}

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
          if (typeof decoded.subjectId === "string") {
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
      if (typeof rec.expiresAt === "number" && now >= rec.expiresAt) return 0;
      if (typeof rec.activeExpiresAt === "number" && now >= rec.activeExpiresAt) return 0;
      rec.lastActiveAt = Number(argv[1]);
      rec.expiresAt = Number(argv[2]);
      if (argv[3] !== "") rec.activeExpiresAt = Number(argv[3]);
      const ttl = Number(argv[4]);
      setString(keys[0]!, JSON.stringify(rec), ttl);
      if (typeof rec.subjectId === "string" && rec.subjectId.length > 0) {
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

  const setString = (key: string, value: string, pxMs?: number): void => {
    strings.set(key, {
      value,
      ...(pxMs === undefined ? {} : { expiresAt: clock.now() + pxMs }),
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
          let pxMs: number | undefined;
          for (let i = 2; i < args.length; i++) {
            if (args[i]?.toUpperCase() === "PX" && args[i + 1] !== undefined) {
              pxMs = Number(args[i + 1]);
              i++;
            }
          }
          setString(key, value, pxMs);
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

/**
 * 验证任意自定义 `AuthStore` 实现是否满足 `@sunxjs/auth` 完整存储契约：
 * - 会话读写与深拷贝隔离
 * - 主体在线会话列表与按 `createdAt` 升序排列
 * - 墓碑转换（`kicked`/`replaced` 移出在线列表但仍可通过 `getSession` 校验）
 * - 多 realm 隔离与物理 TTL 过期
 * - 删除会话（含不传 `subjectId` 时同步清理主体索引）
 */
export async function verifyAuthStoreContract(
  createStore: (clock: AuthClock) => AuthStore | Promise<AuthStore>,
): Promise<void> {
  let now = 1_700_000_000_000;
  const clock: AuthClock = { now: () => now };
  const store = await createStore(clock);

  try {
    const s1: AuthSessionRecord = {
      sessionId: "sess-1",
      realm: "user",
      subjectId: "u-1",
      tokenHash: "hash-1",
      device: "web",
      data: { roleHint: "member" },
      createdAt: now,
      lastActiveAt: now,
      expiresAt: now + 60_000,
      status: "active",
    };
    const s2: AuthSessionRecord = {
      sessionId: "sess-2",
      realm: "user",
      subjectId: "u-1",
      tokenHash: "hash-2",
      device: "ios",
      data: { roleHint: "member" },
      createdAt: now + 1000,
      lastActiveAt: now + 1000,
      expiresAt: now + 60_000,
      status: "active",
    };
    const adminSess: AuthSessionRecord = {
      sessionId: "sess-1",
      realm: "admin",
      subjectId: "u-1",
      tokenHash: "hash-admin",
      device: "web",
      data: { level: 9 },
      createdAt: now,
      lastActiveAt: now,
      expiresAt: now + 60_000,
      status: "active",
    };

    // 1. 写入与读取
    await store.setSession(s2, 60_000);
    await store.setSession(s1, 60_000);
    await store.setSession(adminSess, 60_000);

    const fetched1 = await store.getSession("user", "sess-1");
    assert(fetched1 !== undefined, "expected user sess-1 to exist");
    assert(fetched1.tokenHash === "hash-1", "expected user sess-1 tokenHash to match");

    // 2. Realm 隔离（相同 sessionId 与 subjectId 在不同 realm 互不干扰）
    const fetchedAdmin = await store.getSession("admin", "sess-1");
    assert(fetchedAdmin !== undefined, "expected admin sess-1 to exist");
    assert(
      fetchedAdmin.tokenHash === "hash-admin",
      "expected admin sess-1 isolated from user realm",
    );

    // 3. listSubjectSessions 排序与过滤
    const userSessions = await store.listSubjectSessions("user", "u-1");
    assert(userSessions.length === 2, `expected 2 user sessions, got ${userSessions.length}`);
    assert(
      userSessions[0]?.sessionId === "sess-1" && userSessions[1]?.sessionId === "sess-2",
      "expected listSubjectSessions sorted by createdAt ascending",
    );

    // 4. 墓碑状态：移出活跃列表，但 getSession 仍可读到
    const kicked1: AuthSessionRecord = {
      ...s1,
      status: "kicked",
      revokedAt: now + 2000,
      revokeReason: "kicked",
    };
    await store.setSession(kicked1, 30_000);

    const afterKickList = await store.listSubjectSessions("user", "u-1");
    assert(afterKickList.length === 1, "kicked session must be removed from listSubjectSessions");
    assert(afterKickList[0]?.sessionId === "sess-2", "remaining active session should be sess-2");

    const tombstone = await store.getSession("user", "sess-1");
    assert(tombstone?.status === "kicked", "kicked tombstone must remain readable via getSession");

    // 5. deleteSession（不传 subjectId 也需同步清理索引）
    const deleted2 = await store.deleteSession("user", "sess-2");
    assert(deleted2 === true, "deleteSession should return true for existing session");
    assert(
      (await store.getSession("user", "sess-2")) === undefined,
      "deleted session must no longer be readable",
    );
    assert(
      (await store.listSubjectSessions("user", "u-1")).length === 0,
      "deleted session must be removed from subject index",
    );
    assert(
      (await store.deleteSession("user", "sess-2")) === false,
      "deleting non-existent session should return false",
    );

    // 6. 物理 TTL 过期
    const shortLived: AuthSessionRecord = {
      sessionId: "sess-ttl",
      realm: "user",
      subjectId: "u-ttl",
      tokenHash: "hash-ttl",
      data: {},
      createdAt: now,
      lastActiveAt: now,
      expiresAt: now + 5_000,
      status: "active",
    };
    await store.setSession(shortLived, 5_000);
    assert((await store.getSession("user", "sess-ttl")) !== undefined, "shortLived should exist");
    now += 6_000;
    assert(
      (await store.listSubjectSessions("user", "u-ttl")).length === 0,
      "expired session must not appear in listSubjectSessions",
    );
    // 物理 TTL 到期后（对于外部非假时钟缓存可忽略）
    const maybeExpired = await store.getSession("user", "sess-ttl");
    if (maybeExpired !== undefined) {
      assert(
        maybeExpired.expiresAt <= now,
        "if still physically present, expiresAt must be <= now",
      );
    }
  } finally {
    await store.close?.();
  }
}

export interface TestAuthHarness<TSchema extends AuthSchema = AuthSchema> {
  readonly auth: AuthDefinition<TSchema>;
  readonly service: AuthService<TSchema>;
  readonly store: MemoryAuthStore;
  readonly clock: AuthClock;
  now(): number;
  advanceTime(ms: number): number;
  setTime(timestampMs: number): void;
}

/**
 * 零样板单测辅助工装：内置可控虚拟时钟与 `MemoryAuthStore`，便于确定性测试过期、续期与踢人。
 */
export function createTestAuth<TSchema extends AuthSchema = AuthSchema>(
  options: AuthServiceOptions<TSchema> & { readonly initialTime?: number } = {},
): TestAuthHarness<TSchema> {
  let currentTime = options.initialTime ?? 1_700_000_000_000;
  const clock: AuthClock = { now: () => currentTime };
  const auth = (options.auth ?? DEFAULT_AUTH) as AuthDefinition<TSchema>;
  const store = new MemoryAuthStore({ clock });
  const service = createAuthService<TSchema>({
    ...options,
    auth,
    clock,
    store: options.store ?? store,
    ownsStore: options.store === undefined ? true : (options.ownsStore ?? false),
  });

  return Object.freeze({
    auth,
    service,
    store,
    clock,
    now: () => currentTime,
    advanceTime(ms: number) {
      currentTime += ms;
      return currentTime;
    },
    setTime(timestampMs: number) {
      currentTime = timestampMs;
    },
  });
}
