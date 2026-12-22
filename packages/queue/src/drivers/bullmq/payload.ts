import type { JobStatus, QueueBackoffOptions } from "../../contracts.ts";
import { isRecord } from "../../options/validation.ts";
import type { BullMQJobLike } from "./types.ts";

export interface SunxBullPayload {
  readonly __sunx: 1;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly backoff?: QueueBackoffOptions;
  readonly timeout?: number;
  readonly createdAt: number;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
}

function isSunxBullPayload(value: unknown): value is SunxBullPayload {
  return (
    isRecord(value) &&
    value.__sunx === 1 &&
    typeof value.payload === "string" &&
    isRecord(value.headers)
  );
}

export function unpackBullData(job: BullMQJobLike): SunxBullPayload {
  if (isSunxBullPayload(job.data)) return job.data;
  return {
    __sunx: 1,
    payload: typeof job.data === "string" ? job.data : JSON.stringify(job.data ?? null),
    headers: Object.freeze({}),
    createdAt: job.timestamp ?? Date.now(),
  };
}

export function mapBullState(state: string, attemptsMade: number, maxAttempts: number): JobStatus {
  switch (state) {
    case "delayed":
      return "delayed";
    case "active":
      return "active";
    case "completed":
      return "completed";
    case "failed":
      return attemptsMade >= maxAttempts ? "dead-lettered" : "failed";
    default:
      return "waiting";
  }
}
