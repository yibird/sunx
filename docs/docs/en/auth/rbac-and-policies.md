# RBAC & Resource Policies

## 1. Wildcard Permission Matching (`matchPermission`)

Wildcards are interpreted **only on granted permissions**, never expanding wildcards on required permissions:

| Granted | Required | Result | Rule |
|---|---|---|---|
| `"*"` | Any non-empty permission | `true` | Global wildcard |
| `"order:*"` | `"order:read"` / `"order:item:delete"` | `true` | Trailing `*` matches 1+ sub-segments |
| `"order:*"` | `"orders:read"` | `false` | Strict colon boundary |
| `"*:read"` | `"order:read"` | `true` | Non-final `*` matches exactly 1 segment |
| `"*:read"` | `"system:secret:read"` | `false` | Prevents deep-hierarchy escalation |
| `"**:read"` | `"system:secret:read"` | `true` | `**` matches 1+ segments |
| `"order:read"` | `"order:*"` | **`false`** | Concrete grant never satisfies wildcard requirement |

## 2. Caching Roles/Permissions with `@sunxjs/cache`

```ts
import { createCache } from "@sunxjs/cache";
import { createAuthService } from "@sunxjs/auth";
import { userAuth } from "./auth.ts";

const cache = await createCache({ namespace: "authz" });
const auth = createAuthService({
  auth: userAuth,
  resolveRoles: (userId) => db.findRoles(userId),
  resolvePermissions: (userId) => db.findPermissions(userId),
  permissionCache: { cache, ttl: 300_000 }, // 5m in ms; gracefully falls back to resolver on cache error
});

// Invalidate immediately after updating a user's roles/permissions
await auth.invalidateAuthorizationCache("u-100");
```

## 3. Role, Permission & Resource Policy Checks

```ts
import { definePolicy } from "@sunxjs/auth";
import type { UserSession } from "./auth.ts";

// 1) Role & permission checks with `mode: "all" | "any"` and `orRole` fallback
await auth.requireRoles(session, ["admin"]);
await auth.requirePermissions(session, ["order:write"], { mode: "all", orRole: "admin" });

// 2) Resource-level ABAC / ownership policy
const canEditOrder = definePolicy<UserSession, { readonly ownerId: string; readonly tenantId: string }>(
  "order:edit",
  (s, order) => s.data.tenantId === order.tenantId && s.subjectId === order.ownerId,
);

const allowed = await auth.can(session, canEditOrder, order); // boolean
await auth.authorize(session, canEditOrder, order);           // throws AuthForbiddenError (reason: "policy_denied")
```
