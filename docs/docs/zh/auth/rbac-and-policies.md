# 角色权限（RBAC）与资源策略（Policy）

`@sunxjs/auth` 将权限数据存储与鉴权判定彻底解耦：业务方只需提供 `resolveRoles` 与 `resolvePermissions` 加载函数，即可获得冒号分段通配符匹配、`AND`/`OR` 组合、`orRole` 跨角色兜底、`@sunxjs/cache` 权限缓存以及资源级 `definePolicy()` 能力。

---

## 1. 通配符权限匹配规则（`matchPermission`）

权限字符串推荐使用冒号分段命名（如 `order:read`、`order:item:delete`）。通配符**仅在已授予权限（`granted`）一侧解析**，绝不反向展开目标权限（`required`）：

| 已授予权限（`granted`） | 目标权限（`required`） | 匹配结果 | 规则说明 |
|---|---|---|---|
| `"*"` | 任意非空权限 | `true` | 全局超级通配 |
| `"order:*"` | `"order:read"` / `"order:item:delete"` | `true` | 末尾分段 `*` 匹配其下 1 个或多个子分段 |
| `"order:*"` | `"orders:read"` / `"order"` | `false` | 按冒号边界严格隔离，不跨前缀误匹配 |
| `"*:read"` | `"order:read"` / `"user:read"` | `true` | 非末尾分段 `*` 仅匹配**恰好 1 个**非空分段 |
| `"*:read"` | `"system:secret:read"` | `false` | 防止单层 `*` 越权匹配深层受保护资源 |
| `"**:read"` | `"system:secret:read"` | `true` | `**` 显式匹配 1 个或多个任意深度分段 |
| `"order:read*"` | `"order:readonly"` | `true` | 分段内字符级前缀/后缀通配（无正则 ReDoS 风险） |
| `"order:read"` | `"order:*"` | **`false`** | **防提权保护**：具体权限永远不能满足通配符权限要求 |
| `"order:*"` | `"order:*"` | `true` | 持有通配符可满足同级通配符要求 |

---

## 2. 接入角色/权限解析器与 `@sunxjs/cache` 缓存

为避免每个 HTTP/RPC 请求都查数据库，可直接把 `@sunxjs/cache` 的 `Cache`（或 `ScopedCache`）传给 `permissionCache`：

```ts
import { createCache } from "@sunxjs/cache";
import { createAuthService } from "@sunxjs/auth";
import { userAuth } from "./auth.ts";

const cache = await createCache({ namespace: "authz" });

const auth = createAuthService({
  auth: userAuth,

  // 从数据库/微服务加载主体角色列表
  resolveRoles: async (userId) => {
    return db.queryRolesByUserId(userId); // 返回 ("member" | "vip" | "admin")[]
  },

  // 从数据库加载主体权限列表（允许返回 "*" 或 "order:*" 通配符）
  resolvePermissions: async (userId) => {
    return db.queryPermissionsByUserId(userId);
  },

  // 可选：接入 @sunxjs/cache 自动缓存角色与权限（缓存异常时自动降级回源，不中断鉴权）
  permissionCache: {
    cache,
    ttl: 300_000,                 // 缓存有效期（毫秒），默认 300_000（5 分钟）
    keyPrefix: "sunx:auth:authz", // 缓存逻辑键前缀
  },
});

// 当后台管理员修改某用户的角色或权限后，立即主动失效其缓存
await auth.invalidateAuthorizationCache("u-100");
```

---

## 3. 角色与权限校验 API（含 `orRole` 跨角色兜底）

```ts
// 1. 布尔判断（不抛异常，适合控制 UI 按钮展示或条件分支）
const isVip = await auth.hasRole(session, "vip");
const isMemberOrVip = await auth.hasRole(session, ["member", "vip"], { mode: "any" });

const canManageOrders = await auth.hasPermission(
  session,
  ["order:read", "order:write"],
  {
    mode: "all",       // 默认 "all"（全部满足）；设为 "any" 表示满足任意一个
    orRole: "admin",   // 权限不满足时，若持有 "admin" 角色仍放行（也支持数组 ["admin", "super_admin"]）
  },
);

// 2. 断言校验（不满足时抛出 AuthForbiddenError，并发布 auth.authz.denied 审计事件）
await auth.requireRoles(session, ["admin"]);
await auth.requirePermissions(session, ["order:write"], { orRole: "admin" });
```

---

## 4. 资源级访问控制策略（`definePolicy` / `can` / `authorize`）

RBAC 解决「用户能否操作订单模块」，而**「用户能否修改具体某一条订单（如必须是订单创建者或同租户管理员）」**需要基于具体资源对象的策略判定：

```ts
import { definePolicy } from "@sunxjs/auth";
import type { UserSession } from "./auth.ts";

interface OrderRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly status: "draft" | "paid";
}

// 定义具名、可复用的强类型资源策略（支持同步与异步回调）
export const canEditOrder = definePolicy<UserSession, OrderRecord>(
  "order:edit", // 策略名：被拒绝时会写入 AuthForbiddenError.policyName 与审计事件
  (session, order) => {
    // 必须同租户 + 本人创建 + 仅草稿态允许编辑
    return (
      session.data.tenantId === order.tenantId &&
      session.subjectId === order.ownerId &&
      order.status === "draft"
    );
  },
);

// 在业务服务中使用
const allowed = await auth.can(session, canEditOrder, order); // 返回 boolean
await auth.authorize(session, canEditOrder, order);           // 拒绝时抛出 AuthForbiddenError (reason: "policy_denied")
```

### 鉴权 API 速查表

| API | 失败行为 | 关键选项 |
|---|---|---|
| `getRoles(session)` / `getPermissions(session)` | 返回 `readonly string[]` | 自动走 `permissionCache`（若已配置） |
| `invalidateAuthorizationCache(subjectId)` | 清除该主体角色与权限缓存 | 权限变更后调用 |
| `hasRole(session, roles, opts?)` | 返回 `boolean` | `mode?: "all" \| "any"`（默认 `"all"`） |
| `requireRoles(session, roles, opts?)` | 抛出 `AuthForbiddenError` (`reason: "missing_role"`) | 携带 `missingRoles` |
| `hasPermission(session, perms, opts?)` | 返回 `boolean` | `mode?: "all" \| "any"`、`orRole?: Role \| Role[]` |
| `requirePermissions(session, perms, opts?)` | 抛出 `AuthForbiddenError` (`reason: "missing_permission"`) | 携带 `missingPermissions` |
| `can(session, policy, resource?)` | 返回 `boolean` | 支持 `definePolicy()` 或内联函数 |
| `authorize(session, policy, resource?)` | 抛出 `AuthForbiddenError` (`reason: "policy_denied"`) | 携带 `policyName` |
