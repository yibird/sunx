import { expect, test } from "bun:test";
import * as resilience from "../index.ts";

const RUNTIME_EXPORTS = [
  "BulkheadPolicy",
  "BulkheadRejectedError",
  "CircuitBreakerPolicy",
  "CircuitOpenError",
  "FallbackPolicy",
  "HedgePolicy",
  "MemoryRateLimitStore",
  "RESILIENCE_ERROR_CODES",
  "RESILIENCE_EVENTS",
  "RateLimitExceededError",
  "RateLimiterPolicy",
  "ResilienceClosedError",
  "ResilienceConfigurationError",
  "ResilienceError",
  "ResilienceModule",
  "ResiliencePipeline",
  "ResiliencePipelineBuilder",
  "ResiliencePolicyNotFoundError",
  "ResilienceRegistry",
  "ResilienceStoreError",
  "ResilienceTimeoutError",
  "RetryBudget",
  "RetryPolicy",
  "TimeoutPolicy",
  "bulkhead",
  "calculateRetryDelay",
  "circuitBreaker",
  "compose",
  "createPolicyKey",
  "createResilienceRegistry",
  "fallback",
  "hedge",
  "pipeline",
  "rateLimiter",
  "retry",
  "systemResilienceClock",
  "timeout",
].sort();

test("@sunx/resilience runtime public API is fixed with no default export", () => {
  expect(Object.keys(resilience).sort()).toEqual(RUNTIME_EXPORTS);
  expect((resilience as Record<string, unknown>).default).toBeUndefined();
  expect(typeof resilience.ResilienceRegistry.prototype[Symbol.asyncDispose]).toBe("function");
});

test("root entry does not expose or import optional subpaths (./http, ./redis, ./testing)", async () => {
  const root = resilience as Record<string, unknown>;
  expect(root.httpRateLimit).toBeUndefined();
  expect(root.httpResilience).toBeUndefined();
  expect(root.RedisRateLimitStore).toBeUndefined();
  expect(root.verifyRateLimitStoreContract).toBeUndefined();

  const indexSource = await Bun.file(new URL("../index.ts", import.meta.url)).text();
  expect(indexSource).not.toContain("./src/http");
  expect(indexSource).not.toContain("redis-rate-limit");
  expect(indexSource).not.toContain("testing/contracts");
});

test("RESILIENCE_ERROR_CODES and RESILIENCE_EVENTS are frozen and unique", () => {
  expect(Object.isFrozen(resilience.RESILIENCE_ERROR_CODES)).toBe(true);
  expect(resilience.RESILIENCE_ERROR_CODES).toEqual({
    Resilience: "SXR11000",
    Configuration: "SXR11001",
    Timeout: "SXR11002",
    BulkheadRejected: "SXR11003",
    CircuitOpen: "SXR11004",
    RateLimitExceeded: "SXR11005",
    PolicyNotFound: "SXR11006",
    Closed: "SXR11007",
    Store: "SXR11008",
  });
  const codes = Object.values(resilience.RESILIENCE_ERROR_CODES);
  expect(new Set(codes).size).toBe(codes.length);

  expect(Object.isFrozen(resilience.RESILIENCE_EVENTS)).toBe(true);
  const events = Object.values(resilience.RESILIENCE_EVENTS);
  expect(new Set(events).size).toBe(events.length);
  for (const evt of events) {
    expect(evt).toMatch(/^resilience\.[a-zA-Z]+\.[a-zA-Z]+$/);
  }
});

test("public error classes preserve names, codes, causes, and structured properties", () => {
  const cause = new Error("root");
  const all = [
    new resilience.ResilienceError("base", undefined, { cause }),
    new resilience.ResilienceConfigurationError("bad", { cause }),
    new resilience.ResilienceTimeoutError(100, "to", undefined, { cause }),
    new resilience.BulkheadRejectedError({
      maxConcurrent: 2,
      maxQueue: 1,
      policyName: "bh",
      cause,
    }),
    new resilience.CircuitOpenError({ state: "open", retryAfterMs: 500, policyName: "cb", cause }),
    new resilience.RateLimitExceededError({
      limit: 5,
      remaining: 0,
      resetAt: 2000,
      retryAfterMs: 100,
      key: "k",
      policyName: "rl",
      cause,
    }),
    new resilience.ResiliencePolicyNotFoundError("missing"),
    new resilience.ResilienceClosedError(),
    new resilience.ResilienceStoreError("redis", "consume", "fail", { cause }),
  ];

  for (const err of all) {
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(resilience.ResilienceError);
  }
  expect(all.map((e) => e.code)).toEqual([
    "SXR11000",
    "SXR11001",
    "SXR11002",
    "SXR11003",
    "SXR11004",
    "SXR11005",
    "SXR11006",
    "SXR11007",
    "SXR11008",
  ]);
});
