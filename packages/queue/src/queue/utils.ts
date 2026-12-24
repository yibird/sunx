import type { InjectionToken, ScopeContext } from "@sunxjs/core";
import { tokenName } from "../discovery.ts";
import { QueueConfigurationError, QueueDriverError, QueueError } from "../errors.ts";
import { assertQueueName } from "../options/validation.ts";
import type { QueueDefinition } from "./types.ts";
import { isError, isObject, isString } from "@sunxjs/core/internal";

let standaloneScopeCounter = 0;

/** 独立使用（无 Core 模块容器）时为函数式 Worker 提供的最小 `kind: "job"` 作用域。 */
export function createStandaloneJobScope(): ScopeContext {
  const id = `sunx-job-scope-${++standaloneScopeCounter}`;
  const dispose = async (): Promise<void> => {};
  return {
    id,
    kind: "job",
    async resolve<T>(token: InjectionToken<T>): Promise<T> {
      throw new QueueConfigurationError(
        `Cannot resolve token "${tokenName(token)}" from a standalone job scope without @sunxjs/core ModuleRef.`,
      );
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}

export function errorReason(error: unknown): string {
  if (isError(error)) return error.message || error.name;
  return String(error);
}

export function wrapDriverError(
  driverName: string,
  operation: string,
  queue: string,
  cause: unknown,
): QueueError {
  if (cause instanceof QueueError) return cause;
  return new QueueDriverError(
    `Queue driver "${driverName}" failed during "${operation}" on queue "${queue}".`,
    { driver: driverName, operation, queue, cause },
  );
}

/**
 * 声明强类型队列契约，配合 `queueManager.queue(def)`、`queueManager.registerWorker(...)` 与 `@Processor(def)` 使用。
 */
export function defineQueue<
  Jobs extends Readonly<Record<string, unknown>>,
  const Name extends string = string,
>(name: Name): QueueDefinition<Name, Jobs> {
  return Object.freeze({
    "~sunx.queue": "definition" as const,
    name: assertQueueName(name, "Queue name") as Name,
  });
}

export function isQueueDefinition(value: unknown): value is QueueDefinition {
  return (
    isObject(value) &&
    (value as { "~sunx.queue"?: unknown })["~sunx.queue"] === "definition" &&
    isString((value as { name?: unknown }).name)
  );
}
