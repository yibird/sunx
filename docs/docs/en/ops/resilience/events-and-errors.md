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
| `ResilienceTimeoutError` | `timeout`, `policyName` | Execution exceeded `timeout` |
| `BulkheadRejectedError` | `maxConcurrent`, `maxQueue`, `policyName`, `reason` | Rejected due to `"capacity"`, `"queue-timeout"`, or `"disposed"` |
| `CircuitOpenError` | `state`, `retryAfter`, `policyName` | Circuit is `"open"`, `"isolated"`, or `"half-open"` probe slots are full |
| `RateLimitExceededError` | `limit`, `remaining`, `resetAt`, `retryAfter`, `key`, `policyName` | Rate-limit quota exceeded |
| `ResiliencePolicyNotFoundError` | `policyName` | Named policy missing from `ResilienceRegistry` |
| `ResilienceClosedError` | — | Operation attempted on a closed registry, policy, or store |
| `ResilienceStoreError` | `store`, `operation` | Underlying rate-limit store (e.g. Redis) failed |

---

## 2. Core `EventBus` Events (`RESILIENCE_EVENTS`)

When registered via `ResilienceModule` or given an `eventBus` manually, key actions emit strongly typed Core events (full payload mapping in `ResilienceEventPayloadMap`):

| Constant | Event Name | Payload Fields |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | `policy`, `timeout`, `duration`, `strategy` |
| `RetryAttempted` | `resilience.retry.attempted` | `policy`, `attempt`, `maxAttempts`, `delay`, `reason` (`"error" \| "result"`) |
| `RetryExhausted` | `resilience.retry.exhausted` | `policy`, `attempts`, `budgetDenied` |
| `CircuitOpened` | `resilience.circuit.opened` | `policy`, `from`, `to`, `failureRate?`, `totalCalls?`, `openDuration?` |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | `policy`, `from`, `to` |
| `CircuitClosed` | `resilience.circuit.closed` | `policy`, `from`, `to` |
| `CircuitIsolated` | `resilience.circuit.isolated` | `policy`, `from`, `to` |
| `CircuitRejected` | `resilience.circuit.rejected` | `policy`, `state`, `retryAfter` |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | `policy`, `active`, `queued`, `maxConcurrent`, `maxQueue`, `reason` |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | `policy`, `key`, `limit`, `remaining`, `retryAfter`, `resetAt` |
| `FallbackTriggered` | `resilience.fallback.triggered` | `policy`, `duration` |
| `HedgeSpawned` | `resilience.hedge.spawned` | `policy`, `hedgeIndex`, `delay` |

---

## Related Docs

- [Custom Extensions](./custom-extensions)
- [Contract Testing](./testing)
- [HTTP Protection](./http-protection)
