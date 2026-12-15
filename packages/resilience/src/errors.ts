/** 熔断器状态快照联合类型。 */
export type CircuitState = "closed" | "open" | "half-open" | "isolated";

/** `@sunxjs/resilience` 错误基类；调用方应通过 `instanceof` 分支判断。 */
export class ResilienceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResilienceError";
  }
}

/** 策略或模块配置非法时抛出。 */
export class ResilienceConfigurationError extends ResilienceError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResilienceConfigurationError";
  }
}

/** 执行超过 `timeoutMs` 时抛出。 */
export class ResilienceTimeoutError extends ResilienceError {
  readonly timeoutMs: number;
  readonly policyName: string;

  constructor(
    timeoutMs: number,
    policyName = "timeout",
    message = `Resilience policy "${policyName}" timed out after ${timeoutMs}ms.`,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ResilienceTimeoutError";
    this.timeoutMs = timeoutMs;
    this.policyName = policyName;
  }
}

/** 舱壁并发槽位与等待队列满额，或排队超时时抛出。 */
export class BulkheadRejectedError extends ResilienceError {
  readonly maxConcurrent: number;
  readonly maxQueue: number;
  readonly policyName: string;
  readonly reason: "capacity" | "queue-timeout" | "disposed";

  constructor(options: {
    readonly maxConcurrent: number;
    readonly maxQueue: number;
    readonly policyName: string;
    readonly reason?: "capacity" | "queue-timeout" | "disposed";
    readonly message?: string;
    readonly cause?: unknown;
  }) {
    const reason = options.reason ?? "capacity";
    const defaultMessage =
      reason === "queue-timeout"
        ? `Bulkhead "${options.policyName}" queue wait timed out.`
        : reason === "disposed"
          ? `Bulkhead "${options.policyName}" was disposed while waiting for a slot.`
          : `Bulkhead "${options.policyName}" rejected execution (maxConcurrent=${options.maxConcurrent}, maxQueue=${options.maxQueue}).`;
    super(options.message ?? defaultMessage, {
      cause: options.cause,
    });
    this.name = "BulkheadRejectedError";
    this.maxConcurrent = options.maxConcurrent;
    this.maxQueue = options.maxQueue;
    this.policyName = options.policyName;
    this.reason = reason;
  }
}

/** 熔断器处于 `open`、`isolated` 或 `half-open` 并发探测满额时快速失败抛出。 */
export class CircuitOpenError extends ResilienceError {
  readonly state: Exclude<CircuitState, "closed">;
  readonly retryAfterMs: number;
  readonly policyName: string;

  constructor(options: {
    readonly state: Exclude<CircuitState, "closed">;
    readonly retryAfterMs: number;
    readonly policyName: string;
    readonly message?: string;
    readonly cause?: unknown;
  }) {
    const defaultMessage =
      options.state === "isolated"
        ? `Circuit breaker "${options.policyName}" is manually isolated.`
        : options.state === "half-open"
          ? `Circuit breaker "${options.policyName}" is half-open and probe capacity is exhausted.`
          : `Circuit breaker "${options.policyName}" is open; retry after ${options.retryAfterMs}ms.`;
    super(options.message ?? defaultMessage, {
      cause: options.cause,
    });
    this.name = "CircuitOpenError";
    this.state = options.state;
    this.retryAfterMs = Math.max(0, options.retryAfterMs);
    this.policyName = options.policyName;
  }
}

/** 超过限流配额时抛出，携带标准配额元信息便于映射到 HTTP 429 / Retry-After。 */
export class RateLimitExceededError extends ResilienceError {
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: number;
  readonly retryAfterMs: number;
  readonly key: string;
  readonly policyName: string;

  constructor(options: {
    readonly limit: number;
    readonly remaining: number;
    readonly resetAt: number;
    readonly retryAfterMs: number;
    readonly key: string;
    readonly policyName: string;
    readonly message?: string;
    readonly cause?: unknown;
  }) {
    super(
      options.message ??
        `Rate limit exceeded for policy "${options.policyName}" (key="${options.key}", retryAfterMs=${options.retryAfterMs}).`,
      { cause: options.cause },
    );
    this.name = "RateLimitExceededError";
    this.limit = options.limit;
    this.remaining = Math.max(0, options.remaining);
    this.resetAt = options.resetAt;
    this.retryAfterMs = Math.max(0, options.retryAfterMs);
    this.key = options.key;
    this.policyName = options.policyName;
  }
}

/** 注册中心未找到目标命名策略时抛出。 */
export class ResiliencePolicyNotFoundError extends ResilienceError {
  readonly policyName: string;

  constructor(policyName: string) {
    super(`Resilience policy "${policyName}" is not registered.`);
    this.name = "ResiliencePolicyNotFoundError";
    this.policyName = policyName;
  }
}

/** 在已关闭的注册中心、策略或存储上调用操作时抛出。 */
export class ResilienceClosedError extends ResilienceError {
  constructor(message = "Resilience resource is closed.") {
    super(message);
    this.name = "ResilienceClosedError";
  }
}

/** 底层限流存储执行失败时抛出。 */
export class ResilienceStoreError extends ResilienceError {
  readonly store: string;
  readonly operation: string;

  constructor(store: string, operation: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResilienceStoreError";
    this.store = store;
    this.operation = operation;
  }
}
