---
title: Events, Errors, Custom Stores & Testing
---

# Events, Errors, Custom Stores & Testing

This chapter covers building a custom `IdempotencyStore` (with a zero-dependency `bun:sqlite` implementation), verifying it with `@sunxjs/idempotency/testing`, and the full reference for errors, `EventBus` events, and `IdempotencyObserver`.

---

## 1. Custom `IdempotencyStore` & Contract Verification

### `IdempotencyStore` Protocol

| Member | Required Semantics |
|---|---|
| `readonly name: string` | Store identifier (e.g. `"sqlite"`, `"postgres"`) used in logs, errors, and observer tags |
| `acquire(input)` | **Atomic lock**: if absent or expired, write `state: "processing"`, `lockToken`, `fingerprint`, `expiresAt = now + lockTtlMs`, return `{ acquired: true, record }`; otherwise return `{ acquired: false, record: existing }` |
| `complete(input)` | **Fenced commit**: only if unexpired, `state === "processing"`, and `lockToken` matches, set `state: "completed"`, preserve existing `fingerprint` when omitted, write `value`, set `expiresAt = now + ttlMs`, return `true`; else `false` |
| `release(key, lockToken)` | **Fenced unlock**: delete only if unexpired, `state === "processing"`, and `lockToken` matches; return `true` else `false` |
| `extend(key, lockToken, lockTtlMs)` | **Fenced renew**: extend `expiresAt = now + lockTtlMs` only if unexpired, `state === "processing"`, and `lockToken` matches; return `true` else `false` |
| `get(key)` | Return active unexpired record or `undefined` |
| `delete(key)` | Delete an active record regardless of state (ops reset); return `true` if an unexpired record was deleted |
| `close?()` | Idempotently close resources; subsequent operations must throw `IdempotencyClosedError` |

### Contract Suite & Fake Redis (`@sunxjs/idempotency/testing`)

Verify any custom store in 3 lines with `verifyIdempotencyStoreContract()`:

```ts
import { verifyIdempotencyStoreContract } from "@sunxjs/idempotency/testing";
import { SqliteIdempotencyStore } from "./sqlite-idempotency-store.ts";

// Tests acquire, replay, fencing token protection, release & re-acquire, TTL expiry, delete(), and idempotent close()
verifyIdempotencyStoreContract({
  name: "SqliteIdempotencyStore",
  createStore: (clock) => new SqliteIdempotencyStore({ clock }),
});
```

`@sunxjs/idempotency/testing` also exports `createFakeRedisClient()` (simulating `Bun.RedisClient` / `ioredis`, PX TTLs, and all 4 Lua scripts) with `failNext(error)` fault injection for testing `fail-closed` / `fail-open` in Redis-free CI.

---

## 2. Error Hierarchy (`IdempotencyError`)

| Error Class | HTTP Status | Properties & Trigger |
|---|---|---|
| `IdempotencyError` | — | Base class preserving `cause` |
| `IdempotencyConfigurationError` | — | Invalid options, TTLs, decorator metadata, prefix, or store (fail-fast at startup) |
| `IdempotencyKeyMissingError` | `400` | `header?`; required key missing or custom `key` resolver returned empty |
| `IdempotencyKeyError` | `400` | Blank key, exceeds `maxKeyLength` (`256`), or contains control characters (`\r`, `\n`, `\0`) |
| `IdempotencyConflictError` | `409` (`Retry-After` on `in-flight`) | `key`, `reason` (`"in-flight"` concurrent execution or `"completed"` in `lock-only` mode) |
| `IdempotencyPayloadMismatchError` | `422` | `key`; same key reused with a different request payload / SHA-256 fingerprint |
| `IdempotencyStoreError` | `503` | `store`, `operation`; store failure under `fail-closed` mode |
| `IdempotencyClosedError` | — | Operation attempted on a closed `IdempotencyService` or `IdempotencyStore` |
| `IdempotencyResponseTooLargeError` | `500` (`expose: false`) | `size`, `maxBytes`; response exceeds `maxResponseBytes` with `onResponseTooLarge: "error"` |

---

## 3. Core `EventBus` Events (`IDEMPOTENCY_EVENTS`) & Observer

| Constant | Event Name | Payload | Trigger |
|---|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | `{ key, store, lockTtlMs, timestamp }` | Initial processing lock acquired |
| `RecordReplayed` | `idempotency.record.replayed` | `{ key, store, waited, durationMs, timestamp }` | Cached completed record replayed |
| `RecordCompleted` | `idempotency.record.completed` | `{ key, store, ttlMs, durationMs, timestamp }` | Record committed with matching `lockToken` |
| `RecordReleased` | `idempotency.record.released` | `{ key, store, reason, timestamp }` | Lock released on error, non-cacheable status, stream, or oversize body |
| `RecordConflict` | `idempotency.record.conflict` | `{ key, store, reason, strategy, timestamp }` | In-flight conflict or `lock-only` duplicate |
| `RecordMismatch` | `idempotency.record.mismatch` | `{ key, store, timestamp }` | Fingerprint mismatch before `422` rejection |
| `StoreFailed` | `idempotency.store.failed` | `{ key, store, operation, failureMode, reason, timestamp }` | Store I/O failure (emitted in both `fail-closed` and `fail-open`) |

You can also pass `observer: IdempotencyObserver` to `IdempotencyModule.forRoot()` to capture `{ operation, store, key, durationMs, replayed?, error? }` for Prometheus / OpenTelemetry with automatic fault isolation.
