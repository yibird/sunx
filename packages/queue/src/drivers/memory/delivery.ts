import { errorMessage } from "@sunxjs/core/internal";
import type {
  DriverDeadLetterRecord,
  DriverDelivery,
  DriverNackOptions,
  QueueClock,
} from "../../contracts.ts";
import type { MemoryJobEntry, MemoryConsumer, MemoryQueueState } from "./state.ts";

const COMPACT_HEAD_THRESHOLD = 256;
interface MemoryDeliveryHost {
  readonly clock: QueueClock;
  readonly maxCompletedJobs: number;
  readonly maxDeadLetters: number;
  readonly isClosed: () => boolean;
  readonly pruneDedupForJob: (state: MemoryQueueState, entry: MemoryJobEntry) => void;
}

export class MemoryDelivery {
  constructor(private readonly host: MemoryDeliveryHost) {}

  sequence = 0;

  scheduleDelayed(queue: string, state: MemoryQueueState): void {
    if (this.host.isClosed()) return;
    const earliestEntry = state.delayedHeap.peek();
    if (!earliestEntry) {
      if (state.nextTimer !== undefined) {
        this.host.clock.clearTimeout(state.nextTimer);
        state.nextTimer = undefined;
        state.nextTimerAt = undefined;
      }
      return;
    }

    const earliest = earliestEntry.availableAt;
    if (state.nextTimer !== undefined && state.nextTimerAt === earliest) {
      return;
    }
    if (state.nextTimer !== undefined) {
      this.host.clock.clearTimeout(state.nextTimer);
    }

    const waitMs = Math.max(0, earliest - this.host.clock.now());
    state.nextTimerAt = earliest;
    const handle = this.host.clock.setTimeout(() => {
      state.nextTimer = undefined;
      state.nextTimerAt = undefined;
      if (this.host.isClosed()) return;
      this.promoteDue(queue, state);
      this.dispatch(queue, state);
    }, waitMs);
    handle.unref?.();
    state.nextTimer = handle;
  }

  promoteDue(queue: string, state: MemoryQueueState): void {
    const earliest = state.delayedHeap.peek();
    if (!earliest) return;
    const now = this.host.clock.now();
    if (now < earliest.availableAt) return;
    while (state.delayedHeap.size > 0) {
      const next = state.delayedHeap.peek()!;
      if (next.availableAt > now) break;
      state.delayedHeap.pop();
      next.status = "waiting";
      next.delayMs = 0;
      state.readyHeap.push(next);
    }
    this.scheduleDelayed(queue, state);
  }

  #recordTerminal(state: MemoryQueueState, id: string): void {
    state.terminalOrder.push(id);
    while (state.terminalOrder.length - state.terminalHead > this.host.maxCompletedJobs) {
      const oldest = state.terminalOrder[state.terminalHead]!;
      state.terminalOrder[state.terminalHead] = "";
      state.terminalHead += 1;
      const entry = state.jobs.get(oldest);
      if (entry && (entry.status === "completed" || entry.status === "failed")) {
        this.host.pruneDedupForJob(state, entry);
        state.jobs.delete(oldest);
      }
    }
    if (state.terminalHead === state.terminalOrder.length) {
      state.terminalOrder.length = 0;
      state.terminalHead = 0;
    } else if (
      state.terminalHead >= COMPACT_HEAD_THRESHOLD &&
      state.terminalHead * 2 >= state.terminalOrder.length
    ) {
      state.terminalOrder.splice(0, state.terminalHead);
      state.terminalHead = 0;
    }
  }

  dispatch(queue: string, state: MemoryQueueState): void {
    if (
      this.host.isClosed() ||
      state.paused ||
      state.readyHeap.size === 0 ||
      state.consumers.size === 0
    ) {
      return;
    }

    for (const consumer of state.consumers) {
      while (!this.host.isClosed() && !state.paused && !consumer.closed && !consumer.paused) {
        if (consumer.inFlight >= consumer.concurrency || state.readyHeap.size === 0) break;
        const entry = state.readyHeap.pop();
        if (!entry) break;
        this.#deliver(queue, state, consumer, entry);
      }
    }
  }

  #deliver(
    queue: string,
    state: MemoryQueueState,
    consumer: MemoryConsumer,
    entry: MemoryJobEntry,
  ): void {
    const now = this.host.clock.now();
    entry.attempt += 1;
    entry.status = "active";
    entry.startedAt = now;
    state.active.set(entry.id, entry);
    consumer.inFlight += 1;

    let settled = false;
    const releaseActive = (): void => {
      state.active.delete(entry.id);
    };

    const delivery: DriverDelivery = Object.freeze({
      id: entry.id,
      queue: entry.queue,
      name: entry.name,
      payload: entry.payload,
      headers: entry.headers,
      attempt: entry.attempt,
      maxAttempts: entry.maxAttempts,
      ...(entry.priority === undefined ? {} : { priority: entry.priority }),
      ...(entry.backoff === undefined ? {} : { backoff: entry.backoff }),
      ...(entry.timeout === undefined ? {} : { timeout: entry.timeout }),
      createdAt: entry.createdAt,
      ...(entry.driverOptions === undefined ? {} : { driverOptions: entry.driverOptions }),
      ack: async () => {
        if (settled) return;
        settled = true;
        releaseActive();
        entry.status = "completed";
        entry.finishedAt = this.host.clock.now();
        state.completedCount += 1;
        this.#recordTerminal(state, entry.id);
      },
      nack: async (options: DriverNackOptions) => {
        if (settled) return;
        settled = true;
        releaseActive();
        const finishedAt = this.host.clock.now();
        const reason = options.reason ?? "Job failed";

        if (options.requeue) {
          const delayMs = Math.max(0, options.delayMs ?? 0);
          entry.failedReason = reason;
          entry.delayMs = delayMs;
          entry.availableAt = finishedAt + delayMs;
          entry.sequence = ++this.sequence;
          if (delayMs > 0) {
            entry.status = "delayed";
            state.delayedHeap.push(entry);
            this.scheduleDelayed(queue, state);
          } else {
            entry.status = "waiting";
            state.readyHeap.push(entry);
          }
          return;
        }

        state.failedCount += 1;
        entry.finishedAt = finishedAt;
        entry.failedReason = reason;

        if (options.deadLetter) {
          entry.status = "dead-lettered";
          // 复用不可变 payload 字符串与冻结 headers 引用，避免死信记录重复分配大对象。
          const dlqRecord: DriverDeadLetterRecord = Object.freeze({
            id: entry.id,
            queue: entry.queue,
            name: entry.name,
            payload: entry.payload,
            headers: entry.headers,
            attempts: entry.attempt,
            maxAttempts: entry.maxAttempts,
            reason,
            failedAt: finishedAt,
            createdAt: entry.createdAt,
          });
          state.deadLetters.set(entry.id, dlqRecord);
          while (state.deadLetters.size > this.host.maxDeadLetters) {
            const firstKey = state.deadLetters.keys().next().value;
            if (firstKey === undefined) break;
            state.deadLetters.delete(firstKey);
            const evicted = state.jobs.get(firstKey);
            if (evicted?.status === "dead-lettered") {
              this.host.pruneDedupForJob(state, evicted);
              state.jobs.delete(firstKey);
            }
          }
        } else {
          entry.status = "failed";
          this.#recordTerminal(state, entry.id);
        }
      },
    });

    const execution = Promise.resolve()
      .then(() => consumer.handler(delivery))
      .catch(async (cause) => {
        if (!settled) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: errorMessage(cause),
            error: cause,
          });
        }
      })
      .finally(() => {
        consumer.inFlight -= 1;
        consumer.activePromises.delete(execution);
        if (!this.host.isClosed()) {
          if (state.delayedHeap.size > 0) {
            this.promoteDue(queue, state);
          }
          this.dispatch(queue, state);
        }
      });

    consumer.activePromises.add(execution);
  }
}
