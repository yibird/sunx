# 审计事件、错误与测试工装

本章提供 `@sunxjs/auth` 的完整领域异常体系、Core `EventBus` 审计事件订阅示例，以及零样板的虚拟时钟测试与自定义存储契约验收工具。

---

## 1. 领域异常体系（`AuthError`）

前端与网关可直接基于异常类（`instanceof`）与结构化 `reason` 字段做出精准交互提示（例如区分「登录已过期」与「您的账号已在其他设备登录」）：

| 错误类 | HTTP / RPC 状态 | `reason` / 触发场景 |
|---|---|---|
| `AuthError` | — | 认证领域错误基类 |
| `AuthConfigurationError` | 500 | 非法配置、纯 JWT 调用踢人、路由漏挂 `HttpAuthMiddleware` |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason: "not_logged_in"`（未提供凭证） |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason: "invalid_token"`（格式非法、验签失败、跨 realm 或不存在） |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason: "expired"`（超过绝对 `ttl` 或 JWT `exp`） |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason: "inactive"`（超过 `activeTimeout` 空闲超时） |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason: "kicked"`（被管理员调用 `kickout` 强制下线） |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason: "replaced"`（同端互斥或超过 `maxSessions` 被新登录顶出） |
| `AuthForbiddenError` | 403 / `permission_denied` | `reason: "missing_role" \| "missing_permission" \| "policy_denied"`（附带 `missingRoles` / `missingPermissions` / `policyName`） |
| `AuthCryptoError` | 500 | 密码空串/超长、底层加解密失败 |
| `AuthStoreError` | 503 / `unavailable` | 底层 Redis / Cache 存储读写异常（附带 `store` / `operation`） |
| `AuthClosedError` | 503 / `unavailable` | 对已关闭的服务或存储发起调用 |

---

## 2. EventBus 审计事件（`AUTH_EVENTS`）

`AuthService` 会自动向 `@sunxjs/core` `EVENT_BUS` 发布 8 类冻结事件（**所有负载均不包含明文令牌**，且监听器异常完全隔离）：

```ts
import { EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import {
  AUTH_EVENTS,
  type AuthAuthzDeniedEvent,
  type AuthSessionKickedEvent,
  type AuthSessionLoggedInEvent,
} from "@sunxjs/auth";

@Injectable(EVENT_BUS)
export class SecurityAuditSubscriber {
  constructor(events: EventBus) {
    events.on<AuthSessionLoggedInEvent>(AUTH_EVENTS.SessionLoggedIn, (evt) => {
      auditLog("LOGIN", { realm: evt.realm, userId: evt.subjectId, device: evt.device });
    });

    events.on<AuthSessionKickedEvent>(AUTH_EVENTS.SessionKicked, (evt) => {
      auditLog("KICKED", { realm: evt.realm, userId: evt.subjectId, sessionId: evt.sessionId });
    });

    events.on<AuthAuthzDeniedEvent>(AUTH_EVENTS.AuthzDenied, (evt) => {
      auditLog("FORBIDDEN", { realm: evt.realm, userId: evt.subjectId, reason: evt.reason });
    });
  }
}
```

| 常量键 | 事件名 | 关键负载字段 |
|---|---|---|
| `SessionLoggedIn` | `auth.session.loggedIn` | `realm`、`sessionId`、`subjectId`、`device?`、`expiresAt`、`replacedSessionIds`、`timestamp` |
| `SessionLoggedOut` | `auth.session.loggedOut` | `realm`、`sessionId`、`subjectId?`、`device?`、`timestamp` |
| `SessionKicked` | `auth.session.kicked` | `realm`、`sessionId`、`subjectId`、`device?`、`timestamp` |
| `SessionReplaced` | `auth.session.replaced` | `realm`、`sessionId`、`subjectId`、`replacedBySessionId`、`timestamp` |
| `SessionRenewed` | `auth.session.renewed` | `realm`、`sessionId`、`subjectId`、`lastActiveAt`、`activeExpiresAt?`、`timestamp` |
| `TokenRejected` | `auth.token.rejected` | `realm`、`reason`、`sessionId?`、`timestamp` |
| `AuthzDenied` | `auth.authz.denied` | `realm`、`subjectId`、`sessionId`、`reason`、`missingRoles?`、`missingPermissions?`、`policyName?`、`timestamp` |
| `StoreFailed` | `auth.store.failed` | `realm`、`store`、`operation`、`message`、`timestamp` |

---

## 3. 确定性测试与存储契约验收（`@sunxjs/auth/testing`）

### 示例 1：使用 `createTestAuth` 虚拟时钟测试过期、滑动续期与顶人下线

无需 `setTimeout` 等待真实时间流逝，毫秒级确定性推进时钟：

```ts
import { expect, test } from "bun:test";
import { AuthUnauthenticatedError } from "@sunxjs/auth";
import { createTestAuth } from "@sunxjs/auth/testing";
import { userAuth } from "./auth.ts";

test("sliding activeTimeout renewal and inactive expiration", async () => {
  // 创建自带可控虚拟时钟与 MemoryAuthStore 的测试工装（所有时长选项均以毫秒为单位）
  const harness = createTestAuth({
    auth: userAuth,
    ttl: 60 * 60 * 1000,
    activeTimeout: 10 * 60 * 1000,
    renewThrottle: 2 * 60 * 1000,
  });

  try {
    const { token } = await harness.service.login("u-1", {
      device: "web",
      data: { tenantId: "t-1" },
    });

    // 推进 5 分钟（大于 renewThrottle 2 分钟、小于 activeTimeout 10 分钟）-> 自动触发滑动续期
    harness.advanceTime(5 * 60_000);
    const { renewed } = await harness.service.verifyDetailed(token);
    expect(renewed).toBe(true);

    // 再推进 11 分钟无任何请求 -> 精确抛出 AuthUnauthenticatedError (reason: "inactive")
    harness.advanceTime(11 * 60_000);
    const err = await harness.service.verify(token).catch((e) => e);
    expect(err).toBeInstanceOf(AuthUnauthenticatedError);
    expect((err as AuthUnauthenticatedError).reason).toBe("inactive");
  } finally {
    await harness.service.close();
  }
});
```

### 示例 2：使用 `verifyAuthStoreContract` 验收自定义数据库存储或 Redis 存储

```ts
import { test } from "bun:test";
import { RedisAuthStore } from "@sunxjs/auth/redis";
import { createFakeRedisAuthClient, verifyAuthStoreContract } from "@sunxjs/auth/testing";

test("RedisAuthStore satisfies complete AuthStore contract without live Redis", async () => {
  // 一键验证会话 CRUD、realm 隔离、排序、墓碑转换、索引清理与 TTL 过期
  await verifyAuthStoreContract((clock) =>
    new RedisAuthStore({
      client: createFakeRedisAuthClient(clock),
      ownsClient: true,
      clock,
    }),
  );
});
```
