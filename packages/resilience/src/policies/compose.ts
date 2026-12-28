import type {
  ExecuteOptions,
  RESILIENCE_EXTRA_RETURN,
  ResilienceContext,
  ResiliencePolicy,
  ResiliencePolicySnapshot,
} from "../contracts.ts";
import { ResilienceConfigurationError } from "../errors.ts";
import { assertPolicyName, getNeverAbortedSignal, throwIfAborted } from "../internal/utils.ts";
import { isArray, isFunc } from "@sunxjs/core/internal";

type PolicyExtraReturn<P> = P extends { readonly [RESILIENCE_EXTRA_RETURN]: () => infer E }
  ? E
  : P extends ResiliencePolicy<infer E>
    ? unknown extends E
      ? never
      : E
    : never;

/**
 * 组合弹性管线：将多个 `ResiliencePolicy` 按从外到内顺序嵌套执行，
 * 自动透传合并后的 `AbortSignal` 与外层 `attempt`（例如外层 `Retry` + 内层单次 `Timeout`）。
 */
export class ResiliencePipeline<TExtraReturn = never> implements ResiliencePolicy<TExtraReturn> {
  declare readonly [RESILIENCE_EXTRA_RETURN]: () => TExtraReturn;
  readonly name: string;
  readonly kind = "pipeline" as const;
  readonly #policies: readonly ResiliencePolicy<any>[];

  constructor(name: string, policies: readonly ResiliencePolicy<any>[]) {
    if (!isArray(policies) || policies.length === 0) {
      throw new ResilienceConfigurationError("ResiliencePipeline requires at least one policy.");
    }
    for (const policy of policies) {
      if (!policy || !isFunc(policy.execute)) {
        throw new ResilienceConfigurationError(
          "Every item in ResiliencePipeline must implement ResiliencePolicy.execute().",
        );
      }
    }
    this.name = assertPolicyName(name, "pipeline");
    this.#policies = Object.freeze([...policies]);
  }

  /** 返回管线内部按外→内排列的策略只读列表。 */
  get policies(): readonly ResiliencePolicy<any>[] {
    return this.#policies;
  }

  execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T | TExtraReturn> {
    if (!isFunc(fn)) {
      return Promise.reject(new ResilienceConfigurationError("execute() requires a function."));
    }
    try {
      throwIfAborted(options?.signal);
    } catch (error) {
      return Promise.reject(error);
    }

    const baseSignal = options?.signal ?? getNeverAbortedSignal();
    const hasExplicitSignal = options?.signal !== undefined;
    const baseOptions = options;
    const policies = this.#policies;
    const lastIndex = policies.length;

    const invokeLeaf = (
      currentSignal: AbortSignal,
      currentAttempt: number,
    ): Promise<T | TExtraReturn> => {
      const finalContext: ResilienceContext = Object.freeze({
        signal: currentSignal,
        attempt: currentAttempt,
        policyName: this.name,
      });
      try {
        return Promise.resolve(fn(finalContext));
      } catch (error) {
        return Promise.reject(error);
      }
    };

    const dispatch = (
      index: number,
      currentSignal: AbortSignal,
      currentAttempt: number,
      currentOptions: ExecuteOptions | undefined,
    ): Promise<T | TExtraReturn> => {
      if (index >= lastIndex) {
        return invokeLeaf(currentSignal, currentAttempt);
      }
      const policy = policies[index]!;
      const tracksAttempt = policy.kind === "retry" || policy.kind === "hedge";
      const execOptions =
        currentOptions !== undefined &&
        (currentOptions.signal === currentSignal ||
          (!hasExplicitSignal && currentSignal === baseSignal))
          ? currentOptions
          : currentOptions !== undefined
            ? { ...currentOptions, signal: currentSignal }
            : currentSignal === baseSignal
              ? undefined
              : { signal: currentSignal };

      return policy.execute((ctx) => {
        const nextSignal = ctx.signal;
        const nextAttempt = tracksAttempt ? ctx.attempt : currentAttempt;
        return dispatch(index + 1, nextSignal, nextAttempt, execOptions);
      }, execOptions);
    };

    return dispatch(0, baseSignal, 1, baseOptions);
  }

  snapshot(): ResiliencePolicySnapshot {
    const children = this.#policies.map((p) =>
      p.snapshot ? p.snapshot() : Object.freeze({ name: p.name, kind: p.kind }),
    );
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        policies: Object.freeze(children),
      }),
    });
  }

  async dispose(): Promise<void> {
    const errors: unknown[] = [];
    for (const policy of this.#policies) {
      if (isFunc(policy.dispose)) {
        try {
          await policy.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `Failed to dispose policies in pipeline "${this.name}".`);
    }
  }
}

/** 流式弹性管线构建器（按 `.use()` 调用顺序从外到内执行）。 */
export class ResiliencePipelineBuilder<TExtraReturn = never> {
  readonly #name: string;
  readonly #policies: ResiliencePolicy<any>[] = [];

  constructor(name = "pipeline") {
    this.#name = assertPolicyName(name, "pipeline");
  }

  /** 按外→内顺序追加一个或多个弹性策略。 */
  use<const TPolicies extends readonly ResiliencePolicy<any>[]>(
    ...policies: TPolicies
  ): ResiliencePipelineBuilder<TExtraReturn | PolicyExtraReturn<TPolicies[number]>> {
    for (const policy of policies) {
      if (!policy || !isFunc(policy.execute)) {
        throw new ResilienceConfigurationError(
          "ResiliencePipelineBuilder.use() requires valid ResiliencePolicy instances.",
        );
      }
      this.#policies.push(policy);
    }
    return this as unknown as ResiliencePipelineBuilder<
      TExtraReturn | PolicyExtraReturn<TPolicies[number]>
    >;
  }

  /** 构建不可变的 `ResiliencePipeline` 实例。 */
  build(): ResiliencePipeline<TExtraReturn> {
    return new ResiliencePipeline<TExtraReturn>(this.#name, this.#policies);
  }
}

/**
 * 将多个弹性策略按外→内顺序组合为单一 `ResiliencePipeline`（自动推导 `fallback` 的兜底返回联合类型）。
 * 推荐顺序：`compose(fallback, retry, circuitBreaker, bulkhead, rateLimiter, timeout)`。
 */
export function compose<const TPolicies extends readonly ResiliencePolicy<any>[]>(
  ...policies: TPolicies
): ResiliencePipeline<PolicyExtraReturn<TPolicies[number]>> {
  const name = policies.map((p) => p?.name ?? "policy").join(" -> ");
  return new ResiliencePipeline<PolicyExtraReturn<TPolicies[number]>>(name || "pipeline", policies);
}

/** 创建命名弹性管线构建器。 */
export function pipeline(name = "pipeline"): ResiliencePipelineBuilder {
  return new ResiliencePipelineBuilder(name);
}
