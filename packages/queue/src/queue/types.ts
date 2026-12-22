import type { ModuleRef } from "@sunxjs/core";
import type {
  DeadLetterRecord,
  DriverSubscription,
  EnqueueBatchItem,
  EnqueuedJob,
  EnqueueOptions,
  JobContext,
  JobRecord,
  ListDeadLettersOptions,
  QueueBackoffOptions,
  QueueDriverCapabilities,
  QueueStats,
} from "../contracts.ts";

export interface RegisteredRoute {
  readonly jobName: string;
  readonly timeout?: number;
  readonly maxAttempts?: number;
  readonly backoff?: QueueBackoffOptions;
  readonly moduleRef?: ModuleRef;
  readonly invoke: (job: JobContext<unknown>) => void | Promise<void>;
}

export interface WorkerRuntime {
  readonly queue: string;
  concurrency: number;
  timeout?: number;
  maxAttempts?: number;
  backoff?: QueueBackoffOptions;
  readonly routes: Map<string, RegisteredRoute>;
  subscription?: DriverSubscription;
  paused: boolean;
}

export interface ActiveJobExecution {
  readonly controller: AbortController;
  readonly settled: Promise<void>;
}

export interface QueueBridge {
  readonly capabilities: QueueDriverCapabilities;
  enqueue(
    queue: string,
    name: string,
    data: unknown,
    options?: EnqueueOptions,
  ): Promise<EnqueuedJob>;
  enqueueBatch<T>(
    queue: string,
    items: readonly EnqueueBatchItem<T>[],
  ): Promise<readonly EnqueuedJob[]>;
  getJob<T>(queue: string, id: string): Promise<JobRecord<T> | undefined>;
  removeJob(queue: string, id: string): Promise<boolean>;
  getStats(queue: string): Promise<QueueStats>;
  listDeadLetters<T>(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DeadLetterRecord<T>[]>;
  replayDeadLetter(queue: string, id: string): Promise<boolean>;
  purgeDeadLetters(queue: string): Promise<number>;
  pause(queue: string): Promise<void>;
  resume(queue: string): Promise<void>;
}

/** 强类型队列定义描述符；由 `defineQueue<Jobs>(name)` 创建。 */
export interface QueueDefinition<
  Name extends string = string,
  Jobs extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly "~sunx.queue": "definition";
  readonly name: Name;
  /** 仅用于 TypeScript 编译期携带任务映射类型，运行时不存在。 */
  readonly _jobs?: Jobs;
}

/** 强类型队列批量入队项（按任务名自动关联负载类型）。 */
export type TypedEnqueueBatchItem<Jobs extends Readonly<Record<string, unknown>>> = {
  [K in keyof Jobs & string]: {
    readonly name: K;
    readonly data: Jobs[K];
    readonly options?: EnqueueOptions;
  };
}[keyof Jobs & string];

/** 绑定 `QueueDefinition<Name, Jobs>` 的强类型队列门面。 */
export interface TypedQueue<Jobs extends Readonly<Record<string, unknown>>> {
  readonly name: string;
  readonly capabilities: QueueDriverCapabilities;
  enqueue<K extends keyof Jobs & string>(
    name: K,
    data: Jobs[K],
    options?: EnqueueOptions,
  ): Promise<EnqueuedJob>;
  enqueueBatch(items: readonly TypedEnqueueBatchItem<Jobs>[]): Promise<readonly EnqueuedJob[]>;
  getJob(id: string): Promise<JobRecord<Jobs[keyof Jobs]> | undefined>;
  removeJob(id: string): Promise<boolean>;
  getStats(): Promise<QueueStats>;
  listDeadLetters(
    options?: ListDeadLettersOptions,
  ): Promise<readonly DeadLetterRecord<Jobs[keyof Jobs]>[]>;
  replayDeadLetter(id: string): Promise<boolean>;
  purgeDeadLetters(): Promise<number>;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");
