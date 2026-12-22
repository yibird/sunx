import type {
  DriverDeadLetterRecord,
  DriverDelivery,
  DriverJobEnvelope,
  DriverJobRecord,
  QueueTimerHandle,
} from "../../contracts.ts";
import { MinHeap } from "./heap.ts";

export interface MemoryJobEntry {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  delayMs: number;
  readonly backoff?: DriverJobEnvelope["backoff"];
  readonly timeout?: number;
  readonly deduplicationKey?: string;
  readonly createdAt: number;
  availableAt: number;
  startedAt?: number;
  finishedAt?: number;
  failedReason?: string;
  status: DriverJobRecord["status"];
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  sequence: number;
  heapIndex: number;
}

interface DedupEntry {
  readonly jobId: string;
  readonly expiresAt: number;
}

export interface MemoryConsumer {
  readonly concurrency: number;
  readonly handler: (delivery: DriverDelivery) => Promise<void>;
  inFlight: number;
  paused: boolean;
  closed: boolean;
  readonly activePromises: Set<Promise<void>>;
}

export interface MemoryQueueState {
  readonly readyHeap: MinHeap<MemoryJobEntry>;
  readonly delayedHeap: MinHeap<MemoryJobEntry>;
  readonly active: Map<string, MemoryJobEntry>;
  readonly jobs: Map<string, MemoryJobEntry>;
  readonly terminalOrder: string[];
  terminalHead: number;
  readonly dedup: Map<string, DedupEntry>;
  earliestDedupExpiry: number;
  dedupOpsSincePrune: number;
  dedupNextPruneSize: number;
  readonly deadLetters: Map<string, DriverDeadLetterRecord>;
  readonly consumers: Set<MemoryConsumer>;
  paused: boolean;
  completedCount: number;
  failedCount: number;
  nextTimer?: QueueTimerHandle;
  nextTimerAt?: number;
}

export function compareReady(left: MemoryJobEntry, right: MemoryJobEntry): number {
  const leftPriority = left.priority ?? Number.POSITIVE_INFINITY;
  const rightPriority = right.priority ?? Number.POSITIVE_INFINITY;
  if (leftPriority !== rightPriority) return leftPriority - rightPriority;
  if (left.availableAt !== right.availableAt) return left.availableAt - right.availableAt;
  return left.sequence - right.sequence;
}

export function compareDelayed(left: MemoryJobEntry, right: MemoryJobEntry): number {
  if (left.availableAt !== right.availableAt) return left.availableAt - right.availableAt;
  return left.sequence - right.sequence;
}

export function toJobRecord(entry: MemoryJobEntry): DriverJobRecord {
  return Object.freeze({
    id: entry.id,
    queue: entry.queue,
    name: entry.name,
    payload: entry.payload,
    headers: entry.headers,
    status: entry.status,
    attempt: entry.attempt,
    maxAttempts: entry.maxAttempts,
    ...(entry.priority === undefined ? {} : { priority: entry.priority }),
    ...(entry.delayMs > 0 ? { delayMs: entry.delayMs } : {}),
    createdAt: entry.createdAt,
    availableAt: entry.availableAt,
    ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
    ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
    ...(entry.failedReason === undefined ? {} : { failedReason: entry.failedReason }),
  });
}
