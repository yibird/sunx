import type { AuthClock, AuthSchema, AuthSessionRecord, AuthStore } from "../contracts.ts";
import { DEFAULT_AUTH, type AuthDefinition } from "../define-auth.ts";
import { AuthService, createAuthService, type AuthServiceOptions } from "../service/index.ts";
import { MemoryAuthStore } from "../stores/memory.ts";

export { type FakeRedisAuthClient, createFakeRedisAuthClient } from "./fake-redis.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`AuthStore contract violation: ${message}`);
  }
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
