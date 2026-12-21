---
title: Events & Errors
---

# Events & Errors

Reference for the `@sunxjs/resilience` error hierarchy (`ResilienceError`) and Core `EventBus` events (`RESILIENCE_EVENTS`).

---

## 1. Error Hierarchy (`ResilienceError`)

| Error Class | Key Properties | Description |
|---|---|---|
| `ResilienceError` | `cause?` | Base class for all `@sunxjs/resilience` errors |
| `ResilienceConfigurationError` | — | Invalid policy, pipeline, registry, or module configuration |
| `ResilienceTimeoutError` | `timeoutMs`, `policyName` | Execution exceeded `timeoutMs` |
| `BulkheadRejectedError` | `maxConcurrent`, `maxQueue`, `policyName`, `reason` | Rejected due to `"capacity"`, `"queue-timeout"`, or `"disposed"` |
| `CircuitOpenError` | `state`, `retryAfterMs`, `policyName` | Circuit is `"open"`, `"isolated"`, or `"half-open"` probe slots are full |
| `RateLimitExceededError` | `limit`, `remaining`, `resetAt`, `retryAfterMs`, `key`, `policyName` | Rate-limit quota exceeded |
| `ResiliencePolicyNotFoundError` | `policyName` | Named policy missing from `ResilienceRegistry` |
| `ResilienceClosedError` | — | Operation attempted on a closed registry, policy, or store |
| `ResilienceStoreError` | `store`, `operation` | Underlying rate-limit store (e.g. Redis) failed |

---

## 2. Core `EventBus` Events (`RESILIENCE_EVENTS`)

When registered via `ResilienceModule` or given an `eventBus` manually, key actions emit strongly typed Core events (full payload mapping in `ResilienceEventPayloadMap`):

| Constant | Event Name | Payload Fields |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | `policy`, `timeoutMs`, `durationMs`, `strategy` |
| `RetryAttempted` | `resilience.retry.attempted` | `policy`, `attempt`, `maxAttempts`, `delayMs`, `reason` (`"error" \| "result"`) |
| `RetryExhausted` | `resilience.retry.exhausted` | `policy`, `attempts`, `budgetDenied` |
| `CircuitOpened` | `resilience.circuit.opened` | `policy`, `from`, `to`, `failureRate?`, `totalCalls?`, `openDurationMs?` |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | `policy`, `from`, `to` |
| `CircuitClosed` | `resilience.circuit.closed` | `policy`, `from`, `to` |
| `CircuitIsolated` | `resilience.circuit.isolated` | `policy`, `from`, `to` |
| `CircuitRejected` | `resilience.circuit.rejected` | `policy`, `state`, `retryAfterMs` |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | `policy`, `active`, `queued`, `maxConcurrent`, `maxQueue`, `reason` |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | `policy`, `key`, `limit`, `remaining`, `retryAfterMs`, `resetAt` |
| `FallbackTriggered` | `resilience.fallback.triggered` | `policy`, `durationMs` |
| `HedgeSpawned` | `resilience.hedge.spawned` | `policy`, `hedgeIndex`, `delayMs` |

---

## Related Docs

- [Custom Extensions](./custom-extensions)
- [Contract Testing](./testing)
- [HTTP Protection](./http-protection)
