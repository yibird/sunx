import type { Logger } from "@sunxjs/core";
import type {
  DriverDeadLetterRecord,
  DriverDelivery,
  DriverNackOptions,
  QueueClock,
  QueueTimerHandle,
} from "../../contracts.ts";
import { isRecord } from "../../options/validation.ts";
import { EMPTY_HEADERS } from "../../options/defaults.ts";
import type { RedisCommands } from "./commands.ts";
import {
  ACK_JOB_SCRIPT,
  DEAD_LETTER_JOB_SCRIPT,
  REQUEUE_JOB_SCRIPT,
  START_JOB_SCRIPT,
} from "./lua-scripts.ts";
import { parseXAutoClaimReply, parseXReadGroupReply, type RedisKeySpace } from "./protocol.ts";
import {
  MAX_FAST_POLLS,
  MAX_POLL_ERROR_BACKOFF_MS,
  MAX_POLL_ERROR_STREAK,
  type ParsedStreamEntry,
  type RedisSubscriptionRuntime,
  type StoredRedisJob,
} from "./types.ts";

interface RedisConsumerHost {
  readonly name: "redis";
  readonly keys: RedisKeySpace;
  readonly consumerGroup: string;
  readonly consumerName: string;
  readonly claimIdleMs: number;
  readonly claimIntervalMs: number;
  readonly removeOnComplete: boolean;
  readonly maxCompletedJobs: number;
  readonly completedJobTtlMs: number;
  readonly maxDeadLetters: number;
  readonly promoteIntervalMs: number;
  readonly pauseSyncIntervalMs: number;
  readonly getLogger: () => Logger;
  readonly clock: QueueClock;
  readonly isClosed: () => boolean;
  readonly promoteDelayed: (queue: string) => Promise<number>;
  readonly commands: RedisCommands;
}

/** 管理轮询、待处理消息认领、心跳续约和交付确认。 */
export class RedisConsumer {
  constructor(private readonly host: RedisConsumerHost) {}

  schedulePoll(sub: RedisSubscriptionRuntime, delayMs: number): void {
    if (this.host.isClosed() || sub.closed) return;
    if (sub.timer !== undefined) this.host.clock.clearTimeout(sub.timer);
    const handle = this.host.clock.setTimeout(() => {
      sub.timer = undefined;
      void this.#pollOnce(sub);
    }, delayMs);
    handle.unref?.();
    sub.timer = handle;
  }

  async #isPaused(sub: RedisSubscriptionRuntime): Promise<boolean> {
    if (sub.paused) return true;
    const now = this.host.clock.now();
    if (now - sub.lastPauseSyncAt >= this.host.pauseSyncIntervalMs) {
      const raw = await this.host.commands.send(
        "HGET",
        [this.host.keys.stats(sub.queue), "paused"],
        "pauseCheck",
        sub.queue,
      );
      sub.remotePaused = raw === "1";
      sub.lastPauseSyncAt = now;
    }
    return sub.remotePaused;
  }

  #nextPollDelay(sub: RedisSubscriptionRuntime, receivedCount: number, failed: boolean): number {
    if (failed) {
      sub.fastPollStreak = 0;
      sub.errorStreak = Math.min(sub.errorStreak + 1, MAX_POLL_ERROR_STREAK);
      return Math.min(
        sub.pollIntervalMs * 2 ** sub.errorStreak,
        Math.max(MAX_POLL_ERROR_BACKOFF_MS, sub.pollIntervalMs),
      );
    }
    sub.errorStreak = 0;
    if (
      receivedCount > 0 &&
      sub.inFlight < sub.concurrency &&
      sub.fastPollStreak < MAX_FAST_POLLS
    ) {
      sub.fastPollStreak += 1;
      return 0;
    }
    sub.fastPollStreak = 0;
    return sub.pollIntervalMs;
  }

  async #pollOnce(sub: RedisSubscriptionRuntime): Promise<void> {
    if (this.host.isClosed() || sub.closed || sub.polling) return;

    sub.polling = true;
    let receivedCount = 0;
    let failed = false;

    try {
      if (!(await this.#isPaused(sub)) && sub.concurrency - sub.inFlight > 0) {
        const now = this.host.clock.now();
        if (now - sub.lastPromoteAt >= this.host.promoteIntervalMs) {
          sub.lastPromoteAt = now;
          await this.host.promoteDelayed(sub.queue);
        }

        let remaining = sub.concurrency - sub.inFlight;
        if (remaining > 0 && now - sub.lastClaimAt >= this.host.claimIntervalMs) {
          sub.lastClaimAt = now;
          const claimRaw = await this.host.commands.send(
            "XAUTOCLAIM",
            [
              this.host.keys.stream(sub.queue),
              this.host.consumerGroup,
              this.host.consumerName,
              String(this.host.claimIdleMs),
              sub.claimCursor,
              "COUNT",
              String(remaining),
            ],
            "xautoclaim",
            sub.queue,
          );
          const { nextCursor, entries: claimed } = parseXAutoClaimReply(claimRaw);
          sub.claimCursor = nextCursor;
          for (const entry of claimed) {
            this.#dispatchStreamEntry(sub, entry);
            receivedCount += 1;
          }
        }

        remaining = sub.concurrency - sub.inFlight;
        if (
          remaining > 0 &&
          !this.host.isClosed() &&
          !sub.closed &&
          !sub.paused &&
          !sub.remotePaused
        ) {
          const streamKey = this.host.keys.stream(sub.queue);
          const readRaw = await this.host.commands.send(
            "XREADGROUP",
            [
              "GROUP",
              this.host.consumerGroup,
              this.host.consumerName,
              "COUNT",
              String(remaining),
              "STREAMS",
              streamKey,
              ">",
            ],
            "xreadgroup",
            sub.queue,
          );
          const entries = parseXReadGroupReply(readRaw, streamKey);
          for (const entry of entries) {
            this.#dispatchStreamEntry(sub, entry);
            receivedCount += 1;
          }
        }
      }
    } catch (cause) {
      failed = true;
      this.#logError(
        "queue.driver.redis.pollFailed",
        `Redis poll failed for queue "${sub.queue}"; backing off.`,
        cause,
        { queue: sub.queue, errorStreak: sub.errorStreak + 1 },
      );
    } finally {
      sub.polling = false;
      if (!this.host.isClosed() && !sub.closed) {
        this.schedulePoll(sub, this.#nextPollDelay(sub, receivedCount, failed));
      }
    }
  }

  #logError(
    event: string,
    message: string,
    error: unknown,
    context: Record<string, unknown>,
  ): void {
    try {
      this.host.getLogger().error(message, error, { event, driver: this.host.name, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  #dispatchStreamEntry(sub: RedisSubscriptionRuntime, entry: ParsedStreamEntry): void {
    let jobId = entry.fields.jobId;
    if (!jobId && entry.fields.envelope) {
      try {
        const parsed = JSON.parse(entry.fields.envelope) as { id?: unknown };
        if (typeof parsed.id === "string" && parsed.id.length > 0) jobId = parsed.id;
      } catch {
        // 忽略损坏信封，由下方统一 XACK 清理
      }
    }
    if (!jobId) {
      void this.host.commands
        .send(
          "XACK",
          [this.host.keys.stream(sub.queue), this.host.consumerGroup, entry.entryId],
          "ack",
          sub.queue,
        )
        .catch((cause: unknown) => {
          this.#logError(
            "queue.driver.redis.ackFailed",
            `Failed to acknowledge malformed stream entry on queue "${sub.queue}".`,
            cause,
            { queue: sub.queue, entryId: entry.entryId },
          );
        });
      return;
    }

    const resolvedJobId = jobId;
    const queue = sub.queue;
    const streamKey = this.host.keys.stream(queue);
    const jobsKey = this.host.keys.jobs(queue);
    const statsKey = this.host.keys.stats(queue);
    const completedKey = this.host.keys.completed(queue);
    const dlqKey = this.host.keys.dlq(queue);
    const dlqIndexKey = this.host.keys.dlqIndex(queue);

    sub.inFlight += 1;
    // 领取或接管同一 PEL 消息会替换租约，过期的投递不能结算新所有者的任务。
    const lease = crypto.randomUUID();

    const execution = (async () => {
      const startedRaw = await this.host.commands.evalScript(
        START_JOB_SCRIPT,
        [jobsKey, statsKey, streamKey],
        [
          resolvedJobId,
          this.host.consumerGroup,
          entry.entryId,
          String(this.host.clock.now()),
          lease,
          this.host.consumerName,
        ],
        "consume",
        queue,
      );
      if (typeof startedRaw !== "string") return;

      const stored = JSON.parse(startedRaw) as StoredRedisJob;
      const headers = isRecord(stored.headers) ? stored.headers : EMPTY_HEADERS;

      let settled = false;
      let settling = false;
      let heartbeatStopped = false;
      let heartbeatTimer: QueueTimerHandle | undefined;
      const stopHeartbeat = (): void => {
        heartbeatStopped = true;
        if (heartbeatTimer !== undefined) {
          this.host.clock.clearTimeout(heartbeatTimer);
          heartbeatTimer = undefined;
        }
      };
      const heartbeatIntervalMs = Math.max(1_000, Math.floor(this.host.claimIdleMs / 3));
      const scheduleHeartbeat = (): void => {
        if (heartbeatStopped || settled || this.host.isClosed() || sub.closed) return;
        const handle = this.host.clock.setTimeout(() => {
          heartbeatTimer = undefined;
          if (heartbeatStopped || settled || this.host.isClosed() || sub.closed) return;
          void this.host.commands
            .send(
              "XCLAIM",
              [
                streamKey,
                this.host.consumerGroup,
                this.host.consumerName,
                "0",
                entry.entryId,
                "JUSTID",
              ],
              "heartbeat",
              queue,
            )
            .catch((cause: unknown) => {
              this.#logError(
                "queue.driver.redis.heartbeatFailed",
                `Failed to renew PEL lease for job "${resolvedJobId}" on queue "${queue}".`,
                cause,
                { queue, jobId: resolvedJobId, entryId: entry.entryId },
              );
            })
            .finally(() => {
              scheduleHeartbeat();
            });
        }, heartbeatIntervalMs);
        handle.unref?.();
        heartbeatTimer = handle;
      };
      scheduleHeartbeat();

      const settle = async (run: () => Promise<void>): Promise<void> => {
        if (settled || settling) return;
        settling = true;
        try {
          await run();
          settled = true;
          stopHeartbeat();
        } finally {
          settling = false;
        }
      };

      const delivery: DriverDelivery = Object.freeze({
        id: stored.id,
        queue: stored.queue,
        name: stored.name,
        payload: stored.payload,
        headers,
        attempt: stored.attempt,
        maxAttempts: stored.maxAttempts,
        ...(stored.backoff === undefined ? {} : { backoff: stored.backoff }),
        ...(stored.timeout === undefined ? {} : { timeout: stored.timeout }),
        createdAt: stored.createdAt,
        ...(stored.driverOptions === undefined ? {} : { driverOptions: stored.driverOptions }),
        ack: () =>
          settle(async () => {
            const finishedAt = this.host.clock.now();
            stored.status = "completed";
            stored.finishedAt = finishedAt;
            await this.host.commands.evalScript(
              ACK_JOB_SCRIPT,
              [jobsKey, statsKey, streamKey, completedKey],
              [
                stored.id,
                this.host.consumerGroup,
                entry.entryId,
                this.host.removeOnComplete ? "1" : "0",
                this.host.removeOnComplete ? "" : JSON.stringify(stored),
                String(finishedAt),
                String(this.host.maxCompletedJobs),
                String(this.host.completedJobTtlMs),
                "completed",
                lease,
              ],
              "ack",
              queue,
            );
          }),
        nack: (options: DriverNackOptions) =>
          settle(async () => {
            const now = this.host.clock.now();
            const reason = options.reason ?? "Job failed";

            if (options.requeue) {
              const delayMs = Math.max(0, options.delayMs ?? 0);
              stored.delayMs = delayMs;
              stored.availableAt = now + delayMs;
              stored.failedReason = reason;
              stored.status = delayMs > 0 ? "delayed" : "waiting";
              await this.host.commands.evalScript(
                REQUEUE_JOB_SCRIPT,
                [jobsKey, this.host.keys.delayed(queue), streamKey, statsKey],
                [
                  stored.id,
                  JSON.stringify(stored),
                  String(stored.availableAt),
                  delayMs > 0 ? "1" : "0",
                  this.host.consumerGroup,
                  entry.entryId,
                  lease,
                ],
                "nack",
                queue,
              );
              return;
            }

            stored.finishedAt = now;
            stored.failedReason = reason;

            if (options.deadLetter) {
              stored.status = "dead-lettered";
              const dlqRecord: DriverDeadLetterRecord = Object.freeze({
                id: stored.id,
                queue: stored.queue,
                name: stored.name,
                payload: stored.payload,
                headers,
                attempts: stored.attempt,
                maxAttempts: stored.maxAttempts,
                reason,
                failedAt: now,
                createdAt: stored.createdAt,
              });
              await this.host.commands.evalScript(
                DEAD_LETTER_JOB_SCRIPT,
                [jobsKey, completedKey, dlqKey, statsKey, streamKey, dlqIndexKey],
                [
                  stored.id,
                  JSON.stringify(stored),
                  String(now),
                  JSON.stringify(dlqRecord),
                  String(this.host.maxCompletedJobs),
                  String(this.host.completedJobTtlMs),
                  String(this.host.maxDeadLetters),
                  this.host.consumerGroup,
                  entry.entryId,
                  lease,
                ],
                "nack",
                queue,
              );
            } else {
              stored.status = "failed";
              await this.host.commands.evalScript(
                ACK_JOB_SCRIPT,
                [jobsKey, statsKey, streamKey, completedKey],
                [
                  stored.id,
                  this.host.consumerGroup,
                  entry.entryId,
                  "0",
                  JSON.stringify(stored),
                  String(now),
                  String(this.host.maxCompletedJobs),
                  String(this.host.completedJobTtlMs),
                  "failed",
                  lease,
                ],
                "nack",
                queue,
              );
            }
          }),
      });

      try {
        await sub.handler(delivery);
      } catch (cause) {
        if (!settled && !settling) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: cause instanceof Error ? cause.message : String(cause),
            error: cause,
          });
        }
      } finally {
        stopHeartbeat();
      }
    })()
      .catch((cause: unknown) => {
        this.#logError(
          "queue.driver.redis.deliveryFailed",
          `Failed to settle job "${resolvedJobId}" on queue "${queue}".`,
          cause,
          { queue, jobId: resolvedJobId },
        );
      })
      .finally(() => {
        sub.inFlight -= 1;
        sub.activePromises.delete(execution);
        if (!this.host.isClosed() && !sub.closed && !sub.paused && !sub.remotePaused) {
          this.schedulePoll(sub, this.#nextPollDelay(sub, 1, false));
        }
      });

    sub.activePromises.add(execution);
  }
}
