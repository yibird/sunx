/** 与 `bullmq` `Job` 兼容的最小结构接口（无需静态安装 `bullmq` 类型即可完整校验）。 */
export interface BullMQJobLike {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade?: number;
  readonly timestamp?: number;
  readonly processedOn?: number;
  readonly finishedOn?: number;
  readonly failedReason?: string;
  readonly opts?: {
    readonly attempts?: number;
    readonly delay?: number;
    readonly priority?: number;
    readonly backoff?: number | { readonly type: string; readonly delay?: number };
    readonly jobId?: string;
  };
  getState(): Promise<string>;
  remove(): Promise<void>;
  retry(state?: "failed" | "completed"): Promise<void>;
  discard?(): Promise<void> | void;
}

/** 与 `bullmq` `Queue` 兼容的最小结构接口。 */
export interface BullMQQueueLike {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<BullMQJobLike>;
  addBulk?(
    jobs: readonly {
      readonly name: string;
      readonly data: unknown;
      readonly opts?: Record<string, unknown>;
    }[],
  ): Promise<readonly BullMQJobLike[]>;
  getJob(id: string): Promise<BullMQJobLike | undefined | null>;
  getFailed(start?: number, end?: number): Promise<readonly BullMQJobLike[]>;
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
  clean?(grace: number, limit: number, type?: string): Promise<readonly string[]>;
  isPaused(): Promise<boolean>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
}

/** 与 `bullmq` `Worker` 兼容的最小结构接口。 */
export interface BullMQWorkerLike {
  pause(doNotWaitActive?: boolean): Promise<void> | void;
  resume(): void | Promise<void>;
  close(force?: boolean): Promise<void>;
}

/** `bullmq` 模块导出结构（可通过 `options.bullmq` 注入以便无 Redis 单测）。 */
export interface BullMQModuleLike {
  readonly Queue: new (name: string, opts?: Record<string, unknown>) => BullMQQueueLike;
  readonly Worker: new (
    name: string,
    processor: (job: BullMQJobLike) => Promise<unknown>,
    opts?: Record<string, unknown>,
  ) => BullMQWorkerLike;
  readonly UnrecoverableError?: new (message?: string) => Error;
}

/** `BullMQQueueDriver` 配置项。 */
export interface BullMQQueueDriverOptions {
  /** 传给 BullMQ `Queue` / `Worker` 的 Redis 连接配置（例如 `{ host: "127.0.0.1", port: 6379 }`）。 */
  readonly connection?: unknown;
  /** BullMQ Redis Key 前缀，默认 `"sunx"`。 */
  readonly prefix?: string;
  /** 追加到每条任务的默认 BullMQ `JobsOptions`。 */
  readonly defaultJobOptions?: Readonly<Record<string, unknown>>;
  /** 追加到 `new Queue(name, opts)` 的额外选项。 */
  readonly queueOptions?: Readonly<Record<string, unknown>>;
  /** 追加到 `new Worker(name, processor, opts)` 的额外选项。 */
  readonly workerOptions?: Readonly<Record<string, unknown>>;
  /** 直接注入 `{ Queue, Worker, UnrecoverableError? }`，跳过动态 `import("bullmq")`，便于单测。 */
  readonly bullmq?: BullMQModuleLike;
  /** 自定义异步加载器（高级/测试扩展点）。 */
  readonly loader?: () => Promise<BullMQModuleLike>;
}
