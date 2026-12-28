import { circuitBreaker, compose, fallback, retry, timeout } from "@sunxjs/resilience";

export function createPaymentPipeline() {
  return compose(
    fallback({ handler: () => ({ status: "degraded" as const }) }),
    retry({ maxAttempts: 3, baseDelay: 5, jitter: "none" }),
    circuitBreaker({ failureThreshold: 5, openDuration: 1000 }),
    timeout(500),
  );
}

if (import.meta.main) {
  const pipe = createPaymentPipeline();
  let n = 0;
  const res = await pipe.execute(async () => {
    if (++n < 2) throw new Error("transient");
    return { status: "ok" as const };
  });
  console.log("Result after", n, "attempts:", res);
}
