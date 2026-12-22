import type {
  DeadLetterRecord,
  EnqueueBatchItem,
  EnqueuedJob,
  EnqueueOptions,
  JobRecord,
  ListDeadLettersOptions,
  QueueDriverCapabilities,
  QueueStats,
} from "../contracts.ts";
import { assertQueueName } from "../options/validation.ts";
import type { QueueBridge } from "./types.ts";

/**
 * 类型化的队列生产者与运维门面。
 * 由 `queueManager.queue<T>(name)` 获取；入队前严格校验驱动能力，绝不静默降级不支持的特性。
 */
export class Queue<T = unknown> {
  readonly name: string;
  readonly #bridge: QueueBridge;

  /** @internal 请通过 `queueManager.queue()` 获取队列门面。 */
  constructor(name: string, bridge: QueueBridge) {
    this.name = assertQueueName(name, "Queue name");
    this.#bridge = bridge;
  }

  /** 当前底层驱动的只读能力矩阵。 */
  get capabilities(): QueueDriverCapabilities {
    return this.#bridge.capabilities;
  }

  /** 将单条任务入队。 */
  enqueue(name: string, data: T, options?: EnqueueOptions): Promise<EnqueuedJob> {
    return this.#bridge.enqueue(this.name, name, data, options);
  }

  /** 批量入队任务；所有条目均会预先完成参数、能力与序列化校验。 */
  enqueueBatch(items: readonly EnqueueBatchItem<T>[]): Promise<readonly EnqueuedJob[]> {
    return this.#bridge.enqueueBatch(this.name, items);
  }

  /** 按 ID 查询任务快照（要求驱动 `capabilities.jobLookup === true`）。 */
  getJob(id: string): Promise<JobRecord<T> | undefined> {
    return this.#bridge.getJob<T>(this.name, id);
  }

  /** 按 ID 移除任务（要求驱动 `capabilities.jobLookup === true`）。 */
  removeJob(id: string): Promise<boolean> {
    return this.#bridge.removeJob(this.name, id);
  }

  /** 获取队列统计快照（要求驱动 `capabilities.stats === true`）。 */
  getStats(): Promise<QueueStats> {
    return this.#bridge.getStats(this.name);
  }

  /** 查询队列死信记录（要求驱动 `capabilities.deadLetter === true`）。 */
  listDeadLetters(options?: ListDeadLettersOptions): Promise<readonly DeadLetterRecord<T>[]> {
    return this.#bridge.listDeadLetters<T>(this.name, options);
  }

  /** 将指定死信任务重新投递回主队列（要求驱动 `capabilities.deadLetter === true`）。 */
  replayDeadLetter(id: string): Promise<boolean> {
    return this.#bridge.replayDeadLetter(this.name, id);
  }

  /** 清空队列中的所有死信记录，返回清除条数（要求驱动 `capabilities.deadLetter === true`）。 */
  purgeDeadLetters(): Promise<number> {
    return this.#bridge.purgeDeadLetters(this.name);
  }

  /** 暂停该队列消费。 */
  pause(): Promise<void> {
    return this.#bridge.pause(this.name);
  }

  /** 恢复该队列消费。 */
  resume(): Promise<void> {
    return this.#bridge.resume(this.name);
  }
}
