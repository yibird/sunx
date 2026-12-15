# Multi-Realm & Session Lifecycle

## 1. Multi-Realm Isolation (`defineAuth`)

Declare separate realms (`userAuth`, `adminAuth`) to isolate store keys, DI tokens, HTTP/RPC session slots, and TypeScript types even when both tables share identical IDs:

```ts
import { defineAuth, type AuthServiceOf, type SessionOf } from "@sunxjs/auth";

export const userAuth = defineAuth({
  realm: "user",
  roles: ["member", "vip"] as const,
  permissions: ["order:read", "order:write"] as const,
  devices: ["web", "ios", "android"] as const,
}).withData<{ readonly tenantId: string }>();

export const adminAuth = defineAuth({
  realm: "admin",
  roles: ["operator", "super_admin"] as const,
  permissions: ["tenant:manage", "audit:read"] as const,
  devices: ["console"] as const,
});

export type UserSession = SessionOf<typeof userAuth>;
export type UserAuthService = AuthServiceOf<typeof userAuth>;
```

## 2. Module Registration (`AuthModule`)

| Factory | Use Case | Exported Tokens |
|---|---|---|
| `AuthModule.forRoot(options)` | Single-realm sync config | `AuthService` + `auth.token` |
| `AuthModule.forRootAsync(options)` | Single-realm async config | `AuthService` (+ `options.auth.token` if declared) |
| `AuthModule.forRealm(auth, options)` | Multi-realm sync config | `auth.token` (isolated `rootToken`) |
| `AuthModule.forRealmAsync(auth, options)` | Multi-realm async config | `auth.token` |

## 3. Token Modes (`mode`)

| Mode | Wire Format | Store I/O on `verify` | Kickout / Concurrency / Sliding TTL |
|---|---|---|---|
| `"stateful"` (default) | `${prefix}${sessionId}.${secret}` (only `sha256(secret)` persisted) | 1 O(1) lookup | **Full** |
| `"jwt"` | Compact JWS | **Zero** | Not supported (throws `AuthConfigurationError`) |
| `"hybrid-jwt"` | Compact JWS (`jti = sessionId`) + store hash | Local sig gate first, then 1 lookup | **Full** |

## 4. Dual Timeout, Concurrency & `AuthService` API

- **Dual Timeout**: `ttl` (absolute lifetime in ms, default `604_800_000` / 7 days, throws `AuthUnauthenticatedError` with `reason: "expired"`) + `activeTimeout` (idle timeout in ms, throws `AuthUnauthenticatedError` with `reason: "inactive"`), renewed with `renewThrottle` (ms, default `60_000` / 1 minute, auto-clamped to `activeTimeout / 3`).
- **Concurrency (`concurrency`)**: `"allow"` (default), `"replace-same-device"`, or `"replace-all"`, combined with optional `maxSessions` FIFO eviction. Replaced sessions keep a hashed tombstone (`tombstoneTtl` in ms, default `86_400_000` / 24 hours) so legitimate holders receive `AuthUnauthenticatedError` (`reason: "replaced"`) while forged probes still get `reason: "invalid_token"`.

| Method | Return | Description |
|---|---|---|
| `login(subjectId, opts?)` | `Promise<LoginResult>` | Issues `{ token, session, replacedSessionIds }` |
| `verify(token, opts?)` | `Promise<AuthSession>` | Verifies & renews; throws `AuthUnauthenticatedError` on failure |
| `verifyDetailed(token, opts?)` | `Promise<{ session, renewed }>` | Also reports whether sliding renewal wrote to store |
| `authenticate(token, opts?)` | `Promise<AuthenticateResult>` | Non-throwing discriminated union |
| `logout(sessionId)` / `logoutByToken(token)` / `logoutAll(subjectId, { device? })` | `Promise<boolean \| number>` | Clean user-initiated logout |
| `kickout(subjectId, { device? })` / `kickoutSession(sessionId)` | `Promise<number \| boolean>` | Force offline with `"kicked"` tombstone (`AuthUnauthenticatedError`, `reason: "kicked"`) |
| `getSession(sessionId)` / `listSessions(subjectId, { device? })` | `Promise<...>` | Inspect online sessions |
| `updateSessionData(sessionId, updater)` | `Promise<AuthSession \| undefined>` | Update session `data` preserving remaining TTL |
