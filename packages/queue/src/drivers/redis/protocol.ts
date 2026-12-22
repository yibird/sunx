import type { DriverJobRecord } from "../../contracts.ts";
import { QueueConfigurationError } from "../../errors.ts";
import type { ParsedStreamEntry, StoredRedisJob } from "./types.ts";

export function assertPrefix(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new QueueConfigurationError(`${label} must be a non-empty string without whitespace.`);
  }
  return value;
}

/** 将 Redis Hash / Stream 字段数组（RESP2）或 Map/Object（RESP3）统一解析为字符串字典。 */
export function parseFieldMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      result[String(raw[i])] = String(raw[i + 1]);
    }
    return result;
  }
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      result[String(k)] = String(v);
    }
    return result;
  }
  if (raw !== null && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      result[k] = String(v);
    }
  }
  return result;
}

/** 将 `XRANGE` 风格的 `[entryId, fields][]` 统一解析。 */
export function parseEntryList(raw: unknown): ParsedStreamEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ParsedStreamEntry[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    entries.push({
      entryId: String(item[0]),
      fields: parseFieldMap(item[1]),
    });
  }
  return entries;
}

/** 兼容 RESP2 与 RESP3 解析 `XREADGROUP` 返回值。 */
export function parseXReadGroupReply(raw: unknown, streamKey: string): ParsedStreamEntry[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) {
    const entries: ParsedStreamEntry[] = [];
    for (const streamReply of raw) {
      if (!Array.isArray(streamReply) || streamReply.length < 2) continue;
      entries.push(...parseEntryList(streamReply[1]));
    }
    return entries;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (streamKey in obj) {
      return parseEntryList(obj[streamKey]);
    }
    const entries: ParsedStreamEntry[] = [];
    for (const value of Object.values(obj)) {
      entries.push(...parseEntryList(value));
    }
    return entries;
  }
  return [];
}

/** 解析 `XAUTOCLAIM` 返回值 `[nextStartId, [[id, fields], ...], deletedIds?]`。 */
export function parseXAutoClaimReply(raw: unknown): {
  readonly nextCursor: string;
  readonly entries: ParsedStreamEntry[];
} {
  if (!Array.isArray(raw) || raw.length < 2) {
    return { nextCursor: "0-0", entries: [] };
  }
  const nextCursor = typeof raw[0] === "string" && raw[0].length > 0 ? raw[0] : "0-0";
  return { nextCursor, entries: parseEntryList(raw[1]) };
}

export function toDriverJobRecord(stored: StoredRedisJob): DriverJobRecord {
  return Object.freeze({
    id: stored.id,
    queue: stored.queue,
    name: stored.name,
    payload: stored.payload,
    headers: stored.headers,
    status: stored.status,
    attempt: stored.attempt,
    maxAttempts: stored.maxAttempts,
    ...(stored.delayMs > 0 ? { delayMs: stored.delayMs } : {}),
    createdAt: stored.createdAt,
    availableAt: stored.availableAt,
    ...(stored.startedAt === undefined ? {} : { startedAt: stored.startedAt }),
    ...(stored.finishedAt === undefined ? {} : { finishedAt: stored.finishedAt }),
    ...(stored.failedReason === undefined ? {} : { failedReason: stored.failedReason }),
  });
}

/** 统一管理 `{prefix}:{queue}:*` Redis Key 命名约定。 */
export class RedisKeySpace {
  readonly #prefix: string;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  stream(queue: string): string {
    return `${this.#prefix}:${queue}:stream`;
  }
  delayed(queue: string): string {
    return `${this.#prefix}:${queue}:delayed`;
  }
  jobs(queue: string): string {
    return `${this.#prefix}:${queue}:jobs`;
  }
  completed(queue: string): string {
    return `${this.#prefix}:${queue}:completed`;
  }
  stats(queue: string): string {
    return `${this.#prefix}:${queue}:stats`;
  }
  dedup(queue: string, key: string): string {
    return `${this.#prefix}:${queue}:dedup:${key}`;
  }
  dlq(queue: string): string {
    return `${this.#prefix}:${queue}:dlq`;
  }
  dlqIndex(queue: string): string {
    return `${this.#prefix}:${queue}:dlq:index`;
  }
}
