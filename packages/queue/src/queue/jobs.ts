import type {
  DeadLetterRecord,
  DriverJobEnvelope,
  EnqueueBatchItem,
  EnqueuedJob,
  EnqueueOptions,
  JobRecord,
  ListDeadLettersOptions,
  QueueClock,
  QueueDriver,
  QueueDriverCapabilities,
  QueueEnqueueInterceptorContext,
  QueueInterceptor,
  QueueSerializer,
  QueueStats,
} from "../contracts.ts";
import { QueueCapabilityError, QueueDefinitionError } from "../errors.ts";
import { QUEUE_EVENTS } from "../events.ts";
import { assertJobId, assertJobName } from "../options/validation.ts";
import { normalizeEnqueueOptions, normalizeListDeadLettersOptions } from "../options/jobs.ts";
import type { NormalizedQueueModuleOptions } from "../options/types.ts";
import { wrapDriverError } from "./utils.ts";
import type { QueueTelemetry } from "./observability.ts";
import type { QueueBridge, WorkerRuntime } from "./types.ts";

interface QueueJobsHost extends Pick<QueueBridge, "pause" | "resume"> {
  readonly defaults: NormalizedQueueModuleOptions["defaults"];
  readonly clock: QueueClock;
  readonly serializer: QueueSerializer;
  readonly driver: QueueDriver;
  readonly telemetry: QueueTelemetry;
  readonly enqueueInterceptors: readonly QueueInterceptor[];
  readonly workers: Map<string, WorkerRuntime>;
  readonly assertAccepting: (action: string) => void;
}

/** 连接 Queue 句柄与驱动，处理作业信封、能力检查和投递观测。 */
export class QueueJobs implements QueueBridge {
  constructor(private readonly host: QueueJobsHost) {}

  get capabilities(): QueueDriverCapabilities {
    return this.host.driver.capabilities;
  }

  pause(queue: string): Promise<void> {
    return this.host.pause(queue);
  }

  resume(queue: string): Promise<void> {
    return this.host.resume(queue);
  }

  async enqueue(
    queue: string,
    name: string,
    data: unknown,
    options?: EnqueueOptions,
  ): Promise<EnqueuedJob> {
    this.host.assertAccepting("enqueue jobs");
    const envelope = this.#buildEnvelope(queue, name, data, options);

    let result;
    try {
      result = await this.host.driver.enqueue(envelope);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "enqueue", queue, cause);
    }

    const deduplicated = result.deduplicated === true;
    this.#recordEnqueued(queue, result.id, envelope.name, envelope.delayMs, deduplicated);
    return Object.freeze({ id: result.id, queue, name: envelope.name, deduplicated });
  }

  async enqueueBatch<T>(
    queue: string,
    items: readonly EnqueueBatchItem<T>[],
  ): Promise<readonly EnqueuedJob[]> {
    this.host.assertAccepting("enqueue jobs");
    if (!Array.isArray(items)) {
      throw new QueueDefinitionError("enqueueBatch items must be an array.");
    }
    if (items.length === 0) return Object.freeze([]);

    const envelopes = items.map((item) =>
      this.#buildEnvelope(queue, item.name, item.data, item.options),
    );

    let results;
    try {
      if (typeof this.host.driver.enqueueBatch === "function") {
        results = await this.host.driver.enqueueBatch(envelopes);
      } else {
        const sequential = [];
        for (const envelope of envelopes) sequential.push(await this.host.driver.enqueue(envelope));
        results = sequential;
      }
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "enqueueBatch", queue, cause);
    }

    const jobs: EnqueuedJob[] = results.map((res, idx) => {
      const env = envelopes[idx]!;
      const deduplicated = res.deduplicated === true;
      this.#recordEnqueued(queue, res.id, env.name, env.delayMs, deduplicated);
      return Object.freeze({ id: res.id, queue, name: env.name, deduplicated });
    });

    return Object.freeze(jobs);
  }

  async getJob<T>(queue: string, id: string): Promise<JobRecord<T> | undefined> {
    const validId = assertJobId(id, "id");
    this.#assertCapability("jobLookup", queue, typeof this.host.driver.getJob === "function");
    let raw;
    try {
      raw = await this.host.driver.getJob!(queue, validId);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "getJob", queue, cause);
    }
    if (!raw) return undefined;
    return Object.freeze({
      id: raw.id,
      queue: raw.queue,
      name: raw.name,
      data: this.host.serializer.deserialize<T>(raw.payload),
      headers: raw.headers,
      status: raw.status,
      attempt: raw.attempt,
      maxAttempts: raw.maxAttempts,
      ...(raw.priority === undefined ? {} : { priority: raw.priority }),
      ...(raw.delayMs === undefined ? {} : { delayMs: raw.delayMs }),
      createdAt: raw.createdAt,
      availableAt: raw.availableAt,
      ...(raw.startedAt === undefined ? {} : { startedAt: raw.startedAt }),
      ...(raw.finishedAt === undefined ? {} : { finishedAt: raw.finishedAt }),
      ...(raw.failedReason === undefined ? {} : { failedReason: raw.failedReason }),
    });
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    const validId = assertJobId(id, "id");
    this.#assertCapability("jobLookup", queue, typeof this.host.driver.removeJob === "function");
    try {
      return await this.host.driver.removeJob!(queue, validId);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "removeJob", queue, cause);
    }
  }

  async getStats(queue: string): Promise<QueueStats> {
    this.#assertCapability("stats", queue, typeof this.host.driver.getStats === "function");
    try {
      return await this.host.driver.getStats!(queue);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "getStats", queue, cause);
    }
  }

  async listDeadLetters<T>(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DeadLetterRecord<T>[]> {
    const normalized = normalizeListDeadLettersOptions(options);
    this.#assertCapability(
      "deadLetter",
      queue,
      typeof this.host.driver.listDeadLetters === "function",
    );
    let rawList;
    try {
      rawList = await this.host.driver.listDeadLetters!(queue, normalized);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "listDeadLetters", queue, cause);
    }
    return Object.freeze(
      rawList.map((raw) =>
        Object.freeze({
          id: raw.id,
          queue: raw.queue,
          name: raw.name,
          data: this.host.serializer.deserialize<T>(raw.payload),
          headers: raw.headers,
          attempts: raw.attempts,
          maxAttempts: raw.maxAttempts,
          reason: raw.reason,
          failedAt: raw.failedAt,
          createdAt: raw.createdAt,
        }),
      ),
    );
  }

  async replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.host.assertAccepting("replay dead letters");
    const validId = assertJobId(id, "id");
    this.#assertCapability(
      "deadLetter",
      queue,
      typeof this.host.driver.replayDeadLetter === "function",
    );
    try {
      return await this.host.driver.replayDeadLetter!(queue, validId);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "replayDeadLetter", queue, cause);
    }
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    this.#assertCapability(
      "deadLetter",
      queue,
      typeof this.host.driver.purgeDeadLetters === "function",
    );
    try {
      return await this.host.driver.purgeDeadLetters!(queue);
    } catch (cause) {
      throw wrapDriverError(this.host.driver.name, "purgeDeadLetters", queue, cause);
    }
  }

  #assertCapability(
    capability: keyof QueueDriverCapabilities,
    queue: string,
    methodPresent = true,
  ): void {
    if (!this.host.driver.capabilities[capability] || !methodPresent) {
      throw new QueueCapabilityError(this.host.driver.name, capability, queue);
    }
  }

  #buildEnvelope(
    queue: string,
    name: string,
    data: unknown,
    options?: EnqueueOptions,
  ): DriverJobEnvelope {
    const jobName = assertJobName(name, "jobName");
    const normalized = normalizeEnqueueOptions(options);

    if (normalized.delayMs > 0) this.#assertCapability("delay", queue);
    if (normalized.priority !== undefined) this.#assertCapability("priority", queue);
    if (normalized.jobId !== undefined) this.#assertCapability("deduplication", queue);

    const payload = this.host.serializer.serialize(data);
    let headers = normalized.headers;
    if (this.host.enqueueInterceptors.length > 0) {
      const mutableHeaders: Record<string, string> = { ...headers };
      const interceptorCtx: QueueEnqueueInterceptorContext = {
        queue,
        jobName,
        headers: mutableHeaders,
      };
      for (const interceptor of this.host.enqueueInterceptors) {
        try {
          interceptor.onEnqueue!(interceptorCtx);
        } catch (cause) {
          this.host.telemetry.logError(
            "queue.interceptor.enqueueFailed",
            `Queue interceptor onEnqueue() failed for job "${jobName}" on queue "${queue}".`,
            cause,
            { queue, jobName },
          );
        }
      }
      for (const key of Object.keys(mutableHeaders)) {
        if (typeof mutableHeaders[key] !== "string") delete mutableHeaders[key];
      }
      headers = Object.freeze(mutableHeaders);
    }

    const worker = this.host.workers.get(queue);
    const route = worker?.routes.get(jobName) ?? worker?.routes.get("*");
    const maxAttempts =
      normalized.maxAttempts ??
      route?.maxAttempts ??
      worker?.maxAttempts ??
      this.host.defaults.maxAttempts;
    const backoff =
      normalized.backoff ?? route?.backoff ?? worker?.backoff ?? this.host.defaults.backoff;
    const timeout =
      normalized.timeout ?? route?.timeout ?? worker?.timeout ?? this.host.defaults.timeout;

    const id = normalized.jobId ?? crypto.randomUUID();
    return Object.freeze({
      id,
      queue,
      name: jobName,
      payload,
      headers,
      attempt: 0,
      maxAttempts,
      ...(normalized.priority === undefined ? {} : { priority: normalized.priority }),
      delayMs: normalized.delayMs,
      backoff,
      ...(timeout === undefined ? {} : { timeout }),
      ...(normalized.jobId === undefined ? {} : { deduplicationKey: normalized.jobId }),
      ...(normalized.deduplicationTtlMs === undefined
        ? {}
        : { deduplicationTtlMs: normalized.deduplicationTtlMs }),
      createdAt: this.host.clock.now(),
      ...(normalized.driverOptions === undefined
        ? {}
        : { driverOptions: normalized.driverOptions }),
    });
  }

  #recordEnqueued(
    queue: string,
    jobId: string,
    jobName: string,
    delayMs: number,
    deduplicated: boolean,
  ): void {
    const timestamp = this.host.clock.now();
    this.host.telemetry.emit(QUEUE_EVENTS.JobEnqueued, {
      queue,
      jobId,
      jobName,
      delayMs,
      deduplicated,
      timestamp,
    });
    if (this.host.telemetry.hasObservers) {
      this.host.telemetry.observe({
        kind: "enqueued",
        queue,
        jobId,
        jobName,
        delayMs,
        timestamp,
      });
    }
    if (this.host.telemetry.isDebugEnabled) {
      this.host.telemetry.logDebug("queue.job.enqueued", `Job "${jobName}" (${jobId}) enqueued.`, {
        queue,
        jobId,
        jobName,
        delayMs,
        deduplicated,
      });
    }
  }
}
